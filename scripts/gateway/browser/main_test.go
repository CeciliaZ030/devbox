package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"fmt"
	"log"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"
)

func TestRegistry(t *testing.T) {
	g := &gateway{domain: "browser.example.org", file: t.TempDir() + "/routes"}
	r := route{"work", "bx_first", "node", "env", "100.64.1.1"}
	publish := func(rows ...route) {
		data, _ := json.Marshal(rows)
		if err := os.WriteFile(g.file, data, 0600); err != nil {
			t.Fatal(err)
		}
		g.refresh()
	}
	bad := r
	bad.IP = "127.0.0.1"
	publish(bad)
	if len(g.snapshot()) != 0 {
		t.Fatal("loopback accepted")
	}
	publish(r, r)
	old := g.snapshot()[r.host(g.domain)]
	if old == nil || len(g.snapshot()) != 1 {
		t.Fatal("missing route")
	}
	publish(r)
	if old.life.Err() != nil {
		t.Fatal("unnecessary disconnect")
	}
	for _, field := range []*string{&r.Box, &r.Node, &r.Environment} {
		previous := r.host(g.domain)
		*field += "2"
		publish(r)
		if old.life.Err() == nil || g.snapshot()[previous] != nil {
			t.Fatal("stale origin")
		}
		old = g.snapshot()[r.host(g.domain)]
	}
	past := time.Now().Add(-2 * time.Minute)
	if err := os.Chtimes(g.file, past, past); err != nil {
		t.Fatal(err)
	}
	g.refresh()
	if len(g.snapshot()) != 0 || old.life.Err() == nil {
		t.Fatal("expired snapshot")
	}
}

func TestDenials(t *testing.T) {
	g := &gateway{domain: "browser.example.org"}
	routes := map[string]*target{"vm.browser.example.org": {}}
	g.routes.Store(&routes)
	vm := "https://vm.browser.example.org"
	for _, tc := range []struct {
		host, method, path string
		origins, upgrades  []string
		status             int
	}{
		{"", "GET", "/", nil, nil, 403},
		{"unknown.example.org", "GET", "/", nil, nil, 404},
		{"vm.browser.example.org", "GET", "/ws", nil, []string{"websocket"}, 403},
		{"vm.browser.example.org", "GET", "/ws", []string{"https://other.example.org"}, []string{"websocket"}, 403},
		{"vm.browser.example.org", "GET", "/ws", []string{vm, "https://other.example.org"}, []string{"websocket"}, 403},
		{"vm.browser.example.org", "GET", "/ws", []string{vm}, []string{"websocket", "h2c"}, 403},
		{"vm.browser.example.org", "GET", "/", []string{""}, nil, 403},
		{"vm.browser.example.org", "POST", "/api/auth/browser-session", nil, nil, 403},
		{"vm.browser.example.org", "GET", "/?token=invalid", nil, nil, 400},
		{"vm.browser.example.org", "GET", "/ws?wsTicket=invalid", []string{vm}, []string{"websocket"}, 400},
	} {
		r := httptest.NewRequest(tc.method, tc.path, nil)
		r.Host, r.TLS = tc.host, &tls.ConnectionState{ServerName: tc.host, VerifiedChains: [][]*x509.Certificate{{}}}
		for _, v := range tc.origins {
			r.Header.Add("Origin", v)
		}
		for _, v := range tc.upgrades {
			r.Header.Add("Upgrade", v)
		}
		w := httptest.NewRecorder()
		g.ServeHTTP(w, r)
		if w.Code != tc.status || w.Header().Get("Cache-Control") != "no-store" {
			t.Errorf("%s %s %s: got %d want %d", tc.method, tc.host, tc.path, w.Code, tc.status)
		}
	}
}

func TestUpstreamIdentityAndAuth(t *testing.T) {
	good := `{"authenticated":false,"auth":{"policy":"remote-reachable","bootstrapMethods":["one-time-token"]}}`
	for _, tc := range []struct {
		env, body, extra string
		want             error
	}{
		{"env", good, "", nil}, {"other", good, "", wrongEnv}, {"env", good, "X", unsafeAuth},
		{"env", strings.Replace(good, "false", "true", 1), "", unsafeAuth},
		{"env", strings.Replace(good, "remote-reachable", "local", 1), "", unsafeAuth}, {"env", "{}", "", unsafeAuth},
	} {
		client, server := net.Pipe()
		go func() {
			defer server.Close()
			reader := bufio.NewReader(server)
			for _, body := range []string{fmt.Sprintf(`{"environmentId":%q}`, tc.env), tc.body} {
				req, err := http.ReadRequest(reader)
				if err != nil {
					return
				}
				extra := ""
				if req.URL.Path == "/api/auth/session" {
					extra = tc.extra
				}
				fmt.Fprintf(server, "HTTP/1.1 200 OK\r\nContent-Length: %d\r\n\r\n%s%s", len(body), body, extra)
			}
			server.Read(make([]byte, 1))
		}()
		if err := (route{Environment: "env"}).verify(client, "100.64.1.1:3773"); err != tc.want {
			t.Errorf("got %v want %v", err, tc.want)
		}
		client.Close()
	}
}

func TestBrowserBoundary(t *testing.T) {
	if !loopback("127.0.0.1:19443") || !loopback("[::1]:19443") || loopback("0.0.0.0:443") || loopback(":443") || loopback("127.0.0.1:0") {
		t.Fatal("listener binding")
	}
	const host = "vm.browser.example.org"
	const cache = "private, max-age=86400"
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		for _, h := range []string{"Authorization", "Referer", "Forwarded", "X-Forwarded-Host", "X-Real-IP"} {
			if r.Header.Get(h) != "" {
				t.Errorf("forwarded %s", h)
			}
		}
		if r.Header.Get("Cookie") != "t3_session_test=ok" {
			t.Error("wrong cookies")
		}
		w.Header().Set("Cache-Control", cache)
		w.Header().Set("Access-Control-Allow-Origin", "*")
	}))
	defer upstream.Close()
	proxy := reverse(route{Box: "bx_test", IP: "100.64.1.1"})
	proxy.Transport = &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, "tcp", upstream.Listener.Addr().String())
	}}
	g := gateway{domain: "browser.example.org"}
	routes := map[string]*target{host: {life: context.Background(), proxy: proxy}}
	g.routes.Store(&routes)
	get := func(name, sni string) *httptest.ResponseRecorder {
		r := httptest.NewRequest("GET", "/", nil)
		r.Host, r.TLS = name, &tls.ConnectionState{ServerName: sni, VerifiedChains: [][]*x509.Certificate{{}}}
		for _, h := range []string{"Authorization", "Referer", "Forwarded", "X-Forwarded-Host", "X-Real-IP"} {
			r.Header.Set(h, "private")
		}
		r.Header.Set("Cookie", "other=private; __Host-t3_session_test=ok")
		w := httptest.NewRecorder()
		g.ServeHTTP(w, r)
		return w
	}
	if get(host, g.domain).Code != 403 || get(host, "").Code != 403 {
		t.Fatal("SNI mismatch accepted")
	}
	if get(g.domain, g.domain).Header().Get("Cache-Control") != "no-store" {
		t.Fatal("cacheable picker")
	}
	got := get(host, host)
	if got.Code != 200 || strings.Join(got.Header().Values("Cache-Control"), ",") != cache || got.Header().Get("Access-Control-Allow-Origin") != "" {
		t.Fatal(got.Header())
	}
	var buf bytes.Buffer
	defer log.SetOutput(log.Writer())
	log.SetOutput(&buf)
	w := httptest.NewRecorder()
	proxy.ErrorHandler(w, httptest.NewRequest("GET", "/?private", nil), fmt.Errorf("private: %w", wrongEnv))
	if w.Code != 502 || w.Header().Get("Cache-Control") != "no-store" || !strings.Contains(buf.String(), "box=bx_test reason=T3 identity") || strings.Contains(buf.String(), "private") {
		t.Fatal("unsafe or missing diagnostics")
	}
}
