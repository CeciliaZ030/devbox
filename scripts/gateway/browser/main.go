// A separate, unprivileged HTTPS service. No controller keys or T3 sessions.
package main

import (
	"bufio"
	"context"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"errors"
	"fmt"
	"html/template"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httputil"
	"net/netip"
	"net/url"
	"os"
	"regexp"
	"strings"
	"sync"
	"time"
)

type route struct{ Name, Box, Node, Environment, IP string }

var (
	label   = regexp.MustCompile(`^[a-z0-9]([a-z0-9-]{0,38}[a-z0-9])?$`)
	id      = regexp.MustCompile(`^[a-zA-Z0-9_-]{1,80}$`)
	tailnet = netip.MustParsePrefix("100.64.0.0/10")
	silent  = log.New(io.Discard, "", 0)
	denied  = errors.New("unverified target")
)

func (r route) host(domain string) string {
	// The name is for display only. Reusing it cannot inherit a browser origin.
	sum := sha256.Sum256([]byte(r.Box + "." + r.Node + "." + r.Environment))
	return fmt.Sprintf("vm-%x.%s", sum[:16], domain)
}

type gateway struct {
	domain, file string
	verify       func(context.Context, route) error
	mu           sync.Mutex
	routes       map[string]*target
}

type target struct {
	route
	life   context.Context
	cancel context.CancelFunc
	proxy  *httputil.ReverseProxy
}

// Atomic file replacement is the only interface to the controller. Expire
// snapshots even when the publisher crashes. Cancel upgrades on withdrawal.
func (g *gateway) refresh() {
	f, err := os.Open(g.file)
	var rows []route
	if err == nil {
		defer f.Close()
		info, err := f.Stat()
		if err == nil && time.Since(info.ModTime()) < 90*time.Second && !info.ModTime().After(time.Now()) {
			data, err := io.ReadAll(io.LimitReader(f, 1<<20))
			if err != nil || json.Unmarshal(data, &rows) != nil {
				rows = nil
			}
		}
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	next := map[string]*target{}
	for _, r := range rows {
		ip, err := netip.ParseAddr(r.IP)
		if err != nil || !tailnet.Contains(ip) || !label.MatchString(r.Name) || !strings.HasPrefix(r.Box, "bx_") ||
			!id.MatchString(r.Box) || !id.MatchString(r.Node) || !id.MatchString(r.Environment) {
			continue
		}
		h := r.host(g.domain)
		if old := g.routes[h]; old != nil && old.route == r {
			next[h] = old
			continue
		}
		life, cancel := context.WithCancel(context.Background())
		next[h] = &target{r, life, cancel, g.reverse(r)}
	}
	for h, t := range g.routes {
		if next[h] != t {
			t.cancel()
			t.proxy.Transport.(*http.Transport).CloseIdleConnections()
		}
	}
	g.routes = next
}

// Confirm the peer after TCP connect but before sending any browser bytes.
// Never resolve a reused feature name or honor an HTTP proxy environment.
func whois(ctx context.Context, r route) error {
	tr := &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, "unix", "/var/run/tailscale/tailscaled.sock")
	}, DisableKeepAlives: true}
	req, _ := http.NewRequestWithContext(ctx, "GET", "http://local-tailscaled.sock/localapi/v0/whois?addr="+r.IP+":3773", nil)
	res, err := tr.RoundTrip(req)
	if err != nil {
		return denied
	}
	defer res.Body.Close()
	var reply struct{ Node struct{ StableID string } }
	if res.StatusCode != 200 || json.NewDecoder(res.Body).Decode(&reply) != nil || reply.Node.StableID != r.Node {
		return denied
	}
	return nil
}

// Check the auth policy on the very connection that will carry user traffic.
// A loopback-only or already authenticated upstream must never be published.
func requiresPairing(c net.Conn, addr string) bool {
	if c.SetDeadline(time.Now().Add(5*time.Second)) != nil {
		return false
	}
	req, _ := http.NewRequest("GET", "http://"+addr+"/api/auth/session", nil)
	if req.Write(c) != nil {
		return false
	}
	res, err := http.ReadResponse(bufio.NewReader(c), req)
	if err != nil {
		return false
	}
	defer res.Body.Close()
	var session struct {
		Authenticated *bool
		Auth          struct {
			Policy           string
			BootstrapMethods []string
		}
	}
	body, err := io.ReadAll(io.LimitReader(res.Body, 16384))
	return err == nil && res.StatusCode == 200 && !res.Close && json.Unmarshal(body, &session) == nil &&
		session.Authenticated != nil && !*session.Authenticated && session.Auth.Policy == "remote-reachable" &&
		len(session.Auth.BootstrapMethods) == 1 && session.Auth.BootstrapMethods[0] == "one-time-token" &&
		c.SetDeadline(time.Time{}) == nil
}

func (g *gateway) reverse(r route) *httputil.ReverseProxy {
	addr := net.JoinHostPort(r.IP, "3773")
	transport := &http.Transport{ResponseHeaderTimeout: 30 * time.Second, IdleConnTimeout: 15 * time.Second,
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
			defer cancel()
			c, err := (&net.Dialer{}).DialContext(ctx, "tcp", addr)
			if err != nil {
				return nil, err
			}
			if g.verify(ctx, r) != nil || !requiresPairing(c, addr) {
				c.Close()
				return nil, denied
			}
			return c, nil
		}}
	return &httputil.ReverseProxy{Transport: transport, ErrorLog: silent,
		Rewrite: func(p *httputil.ProxyRequest) {
			p.SetURL(&url.URL{Scheme: "http", Host: addr})
			h := p.Out.Header
			h.Del("Cookie")
			h.Del("Referer")
			h.Del("Authorization")
			for k := range h {
				if strings.HasPrefix(k, "X-Forwarded-") || strings.HasPrefix(k, "X-Real-") {
					h.Del(k)
				}
			}
			if p.In.Header.Get("Origin") != "" {
				h.Set("Origin", "http://"+addr)
			}
			for _, c := range p.In.Cookies() {
				if strings.HasPrefix(c.Name, "__Host-t3_session_") {
					c.Name = strings.TrimPrefix(c.Name, "__Host-")
					p.Out.AddCookie(c)
				}
			}
		},
		ModifyResponse: func(res *http.Response) error {
			cookies := res.Cookies()
			res.Header.Del("Set-Cookie")
			for _, c := range cookies {
				if !strings.HasPrefix(c.Name, "t3_session_") {
					continue
				}
				c.Name = "__Host-" + c.Name
				c.Domain = ""
				c.Path = "/"
				c.Secure = true
				c.HttpOnly = true
				c.SameSite = http.SameSiteStrictMode
				res.Header.Add("Set-Cookie", c.String())
			}
			for k := range res.Header {
				if strings.HasPrefix(k, "Access-Control-") {
					res.Header.Del(k)
				}
			}
			return nil
		},
		ErrorHandler: func(w http.ResponseWriter, _ *http.Request, _ error) { http.Error(w, "Devbox unavailable", 502) },
	}
}

var picker = template.Must(template.New("index").Parse(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Devboxes</title>
<style>body{font:18px system-ui;max-width:34rem;margin:10vh auto;padding:1rem;background:#111720;color:#eef}a{display:block;color:#a6e5db;border-top:1px solid #475261;padding:1rem 0;text-decoration:none}a:hover{text-decoration:underline}small{color:#abc}</style>
<h1>Devboxes</h1><p>Choose a workspace to open T3 Code.</p>
{{range $host,$name := .}}<a href="https://{{$host}}/">{{$name}} ↗</a>{{else}}<p>No workspaces available.</p>{{end}}
<p><small>Refresh to check for new workspaces.</small></p>`))

func (g *gateway) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Referrer-Policy", "no-referrer")
	w.Header().Set("X-Frame-Options", "SAMEORIGIN")
	host, _, err := net.SplitHostPort(r.Host)
	if err != nil {
		host = r.Host
	}
	if r.TLS == nil || len(r.TLS.VerifiedChains) == 0 || host != r.TLS.ServerName || r.URL.IsAbs() || r.Method == "CONNECT" {
		http.Error(w, "Denied", 403)
		return
	}
	g.mu.Lock()
	t := g.routes[r.Host]
	if r.Host == g.domain && r.URL.Path == "/" && r.Method == "GET" {
		names := map[string]string{}
		for h, entry := range g.routes {
			names[h] = entry.Name
		}
		g.mu.Unlock()
		w.Header().Set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'")
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		picker.Execute(w, names)
		return
	}
	g.mu.Unlock()
	if t == nil {
		http.NotFound(w, r)
		return
	}
	origin := r.Header.Get("Origin")
	upgrade := r.Header.Get("Upgrade")
	needsOrigin := origin != "" || upgrade != "" || (r.Method != "GET" && r.Method != "HEAD")
	if (needsOrigin && origin != "https://"+r.Host) || (upgrade != "" && !strings.EqualFold(upgrade, "websocket")) {
		http.Error(w, "Denied", 403)
		return
	}
	query, err := url.ParseQuery(r.URL.RawQuery)
	if err != nil {
		http.Error(w, "Invalid query", 400)
		return
	}
	for k := range query {
		if strings.Contains(strings.ToLower(k), "token") || strings.EqualFold(k, "wsTicket") || strings.EqualFold(k, "dpop") {
			http.Error(w, "Use browser pairing", 400)
			return
		}
	}
	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()
	stop := context.AfterFunc(t.life, cancel)
	defer stop()
	t.proxy.ServeHTTP(w, r.WithContext(ctx))
}

func main() {
	domain := os.Getenv("BROWSER_DOMAIN")
	if !regexp.MustCompile(`^[a-z0-9-]+(\.[a-z0-9-]+)+(:[0-9]+)?$`).MatchString(domain) {
		log.Fatal("invalid BROWSER_DOMAIN")
	}
	dir := os.Getenv("CREDENTIALS_DIRECTORY")
	ca, err := os.ReadFile(dir + "/client-ca.pem")
	pool := x509.NewCertPool()
	if err != nil || !pool.AppendCertsFromPEM(ca) {
		log.Fatal("missing dedicated client CA")
	}
	g := &gateway{domain: domain, file: os.Getenv("BROWSER_ROUTES"), verify: whois}
	g.refresh()
	go func() {
		for range time.Tick(time.Second) {
			g.refresh()
		}
	}()
	s := http.Server{Addr: os.Getenv("BROWSER_LISTEN"), Handler: g, ErrorLog: silent, ReadHeaderTimeout: 10 * time.Second, IdleTimeout: 60 * time.Second,
		TLSConfig:    &tls.Config{MinVersion: tls.VersionTLS13, ClientAuth: tls.RequireAndVerifyClientCert, ClientCAs: pool},
		TLSNextProto: map[string]func(*http.Server, *tls.Conn, http.Handler){}}
	listen, err := netip.ParseAddrPort(s.Addr)
	if err != nil || !listen.Addr().IsLoopback() || listen.Port() == 0 || g.file == "" {
		log.Fatal("need a loopback listener and registry")
	}
	if s.ListenAndServeTLS(dir+"/server.pem", dir+"/server.key") != nil {
		log.Fatal("HTTPS listener failed")
	}
}
