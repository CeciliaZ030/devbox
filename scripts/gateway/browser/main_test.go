package main

import (
	"bufio"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"fmt"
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
		if w.Code != tc.status {
			t.Errorf("%s %s %s: got %d want %d", tc.method, tc.host, tc.path, w.Code, tc.status)
		}
	}
}

func TestUpstreamAuth(t *testing.T) {
	good := `{"authenticated":false,"auth":{"policy":"remote-reachable","bootstrapMethods":["one-time-token"]}}`
	for _, tc := range []struct{ body, extra string }{
		{good, ""}, {good, "X"}, {strings.Replace(good, "false", "true", 1), ""}, {strings.Replace(good, "remote-reachable", "local", 1), ""}, {"{}", ""},
	} {
		client, server := net.Pipe()
		go func() {
			defer server.Close()
			http.ReadRequest(bufio.NewReader(server))
			fmt.Fprintf(server, "HTTP/1.1 200 OK\r\nContent-Length: %d\r\n\r\n%s%s", len(tc.body), tc.body, tc.extra)
			server.Read(make([]byte, 1))
		}()
		if requiresPairing(client, "100.64.1.1:3773") != (tc.body == good && tc.extra == "") {
			t.Errorf("wrong policy decision for extra=%q", tc.extra)
		}
		client.Close()
	}
}
