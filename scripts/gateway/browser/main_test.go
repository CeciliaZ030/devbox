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
	publish(r, bad)
	// Invalid input alone must not produce a target.
	publish(bad)
	if len(g.routes) != 0 {
		t.Fatal("loopback accepted")
	}
	publish(r)
	old := g.routes[r.host(g.domain)]
	if old == nil {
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
		if old.life.Err() == nil || g.routes[previous] != nil {
			t.Fatal("stale origin")
		}
		old = g.routes[r.host(g.domain)]
	}
	past := time.Now().Add(-2 * time.Minute)
	if err := os.Chtimes(g.file, past, past); err != nil {
		t.Fatal(err)
	}
	g.refresh()
	if len(g.routes) != 0 || old.life.Err() == nil {
		t.Fatal("expired snapshot")
	}
}

func TestDenials(t *testing.T) {
	g := &gateway{domain: "browser.example.org", routes: map[string]*target{"vm.browser.example.org": {}}}
	for _, tc := range []struct {
		host, method, path, origin, upgrade string
		status                              int
	}{
		{"unknown.example.org", "GET", "/", "", "", 404},
		{"vm.browser.example.org", "GET", "/ws", "", "websocket", 403},
		{"vm.browser.example.org", "GET", "/ws", "https://other.example.org", "websocket", 403},
		{"vm.browser.example.org", "POST", "/api/auth/browser-session", "", "", 403},
		{"vm.browser.example.org", "GET", "/?token=invalid", "", "", 400},
		{"vm.browser.example.org", "GET", "/ws?wsTicket=invalid", "https://vm.browser.example.org", "websocket", 400},
	} {
		r := httptest.NewRequest(tc.method, tc.path, nil)
		r.Host = tc.host
		r.TLS = &tls.ConnectionState{ServerName: r.Host, VerifiedChains: [][]*x509.Certificate{{}}}
		r.Header.Set("Origin", tc.origin)
		r.Header.Set("Upgrade", tc.upgrade)
		w := httptest.NewRecorder()
		g.ServeHTTP(w, r)
		if w.Code != tc.status {
			t.Errorf("got %d want %d", w.Code, tc.status)
		}
	}
}

func TestUpstreamAuth(t *testing.T) {
	good := `{"authenticated":false,"auth":{"policy":"remote-reachable","bootstrapMethods":["one-time-token"]}}`
	for _, body := range []string{good, strings.Replace(good, "false", "true", 1), strings.Replace(good, "remote-reachable", "local", 1), "{}"} {
		client, server := net.Pipe()
		go func() {
			defer server.Close()
			http.ReadRequest(bufio.NewReader(server))
			fmt.Fprintf(server, "HTTP/1.1 200 OK\r\nContent-Length: %d\r\n\r\n%s", len(body), body)
			server.Read(make([]byte, 1)) // keep the simulated HTTP connection open until the client closes it
		}()
		if requiresPairing(client, "100.64.1.1:3773") != (body == good) {
			t.Error("wrong policy decision")
		}
		client.Close()
	}
}
