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
	"sync/atomic"
	"time"
)

type route struct{ Name, Box, Node, Environment, IP string }

var (
	label      = regexp.MustCompile(`^[a-z0-9]([a-z0-9-]{0,38}[a-z0-9])?$`)
	id         = regexp.MustCompile(`^[a-zA-Z0-9_-]{1,80}$`)
	tailnet    = netip.MustParsePrefix("100.64.0.0/10")
	silent     = log.New(io.Discard, "", 0)
	denied     = errors.New("tailnet identity")
	wrongEnv   = errors.New("T3 identity")
	unsafeAuth = errors.New("T3 auth policy")
	tailscaled = &http.Transport{IdleConnTimeout: 30 * time.Second, DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, "unix", "/var/run/tailscale/tailscaled.sock")
	}}
	picker = template.Must(template.New("index").Parse(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Devboxes</title>
<style>body{font:18px system-ui;max-width:34rem;margin:10vh auto;padding:1rem;background:#111720;color:#eef}a{display:block;color:#a6e5db;border-top:1px solid #475261;padding:1rem 0;text-decoration:none}a:hover{text-decoration:underline}small{color:#abc}</style>
<h1>Devboxes</h1><p>Choose a workspace to open T3 Code.</p>
{{range $host,$t := .}}<a href="https://{{$host}}/">{{$t.Name}} ↗</a>{{else}}<p>No workspaces available.</p>{{end}}
<p><small>Refresh to check for new workspaces.</small></p>`))
)

func (r route) host(domain string) string {
	sum := sha256.Sum256([]byte(r.Box + "." + r.Node + "." + r.Environment))
	return fmt.Sprintf("vm-%x.%s", sum[:16], domain)
}

type gateway struct {
	domain, file string
	routes       atomic.Pointer[map[string]*target]
}

type target struct {
	route
	life   context.Context
	cancel context.CancelFunc
	proxy  *httputil.ReverseProxy
}

func (g *gateway) snapshot() map[string]*target {
	if snap := g.routes.Load(); snap != nil {
		return *snap
	}
	return nil
}

func (g *gateway) refresh() {
	var rows []route
	if f, err := os.Open(g.file); err == nil {
		if info, err := f.Stat(); err == nil {
			if age := time.Since(info.ModTime()); age >= 0 && age < 90*time.Second {
				if data, err := io.ReadAll(io.LimitReader(f, 1<<20)); err == nil && json.Unmarshal(data, &rows) != nil {
					rows = nil
				}
			}
		}
		f.Close()
	}
	prev, next := g.snapshot(), map[string]*target{}
	for _, r := range rows {
		ip, err := netip.ParseAddr(r.IP)
		if err != nil || !tailnet.Contains(ip) || !label.MatchString(r.Name) || !strings.HasPrefix(r.Box, "bx_") ||
			!id.MatchString(r.Box) || !id.MatchString(r.Node) || !id.MatchString(r.Environment) {
			continue
		}
		h := r.host(g.domain)
		if next[h] != nil {
			continue
		}
		if old := prev[h]; old != nil && old.route == r {
			next[h] = old
			continue
		}
		life, cancel := context.WithCancel(context.Background())
		next[h] = &target{r, life, cancel, reverse(r)}
	}
	g.routes.Store(&next)
	for h, t := range prev {
		if next[h] != t {
			t.cancel()
			t.proxy.Transport.(*http.Transport).CloseIdleConnections()
		}
	}
}

func whois(ctx context.Context, r route) error {
	req, _ := http.NewRequestWithContext(ctx, "GET", "http://local-tailscaled.sock/localapi/v0/whois?addr="+r.IP+":3773", nil)
	res, err := tailscaled.RoundTrip(req)
	if err != nil {
		return denied
	}
	defer res.Body.Close()
	body, err := io.ReadAll(io.LimitReader(res.Body, 1<<20+1))
	var reply struct{ Node struct{ StableID string } }
	if err != nil || len(body) > 1<<20 || res.StatusCode != 200 || json.Unmarshal(body, &reply) != nil || reply.Node.StableID != r.Node {
		return denied
	}
	return nil
}

// Both probes run on the pinned socket before any browser data is sent.
func (r route) verify(c net.Conn, addr string) error {
	br := bufio.NewReader(c)
	get := func(path string, out any) bool {
		req, _ := http.NewRequest("GET", "http://"+addr+path, nil)
		if req.Write(c) != nil {
			return false
		}
		res, err := http.ReadResponse(br, req)
		if err != nil {
			return false
		}
		defer res.Body.Close()
		body, err := io.ReadAll(io.LimitReader(res.Body, 16385))
		return err == nil && len(body) <= 16384 && br.Buffered() == 0 && res.StatusCode == 200 && !res.Close && json.Unmarshal(body, out) == nil
	}
	var info struct{ EnvironmentID string }
	if c.SetDeadline(time.Now().Add(5*time.Second)) != nil || !get("/.well-known/t3/environment", &info) || info.EnvironmentID != r.Environment {
		return wrongEnv
	}
	var session struct {
		Authenticated *bool
		Auth          struct {
			Policy           string
			BootstrapMethods []string
		}
	}
	if !get("/api/auth/session", &session) || session.Authenticated == nil || *session.Authenticated ||
		session.Auth.Policy != "remote-reachable" || len(session.Auth.BootstrapMethods) != 1 ||
		session.Auth.BootstrapMethods[0] != "one-time-token" {
		return unsafeAuth
	}
	return c.SetDeadline(time.Time{})
}

func reverse(r route) *httputil.ReverseProxy {
	addr := net.JoinHostPort(r.IP, "3773")
	transport := &http.Transport{ResponseHeaderTimeout: 30 * time.Second, IdleConnTimeout: 15 * time.Second,
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
			defer cancel()
			c, err := (&net.Dialer{}).DialContext(ctx, "tcp", addr)
			if err != nil {
				return nil, err
			}
			if err = whois(ctx, r); err == nil {
				err = r.verify(c, addr)
			}
			if err != nil {
				c.Close()
				return nil, err
			}
			return c, nil
		}}
	return &httputil.ReverseProxy{Transport: transport, ErrorLog: silent,
		Rewrite: func(p *httputil.ProxyRequest) {
			p.SetURL(&url.URL{Scheme: "http", Host: addr})
			h := p.Out.Header
			for k := range h {
				if k == "Cookie" || k == "Referer" || k == "Authorization" || strings.HasPrefix(k, "X-Forwarded-") || strings.HasPrefix(k, "X-Real-") {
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
				if strings.HasPrefix(c.Name, "t3_session_") {
					c.Name, c.Domain, c.Path, c.Secure, c.HttpOnly, c.SameSite = "__Host-"+c.Name, "", "/", true, true, http.SameSiteStrictMode
					res.Header.Add("Set-Cookie", c.String())
				}
			}
			for k := range res.Header {
				if strings.HasPrefix(k, "Access-Control-") {
					res.Header.Del(k)
				}
			}
			return nil
		},
		ErrorHandler: func(w http.ResponseWriter, req *http.Request, err error) {
			reason := "upstream unavailable"
			for _, known := range []error{denied, wrongEnv, unsafeAuth} {
				if errors.Is(err, known) {
					reason = known.Error()
					break
				}
			}
			if req.Context().Err() == nil {
				log.Printf("box=%s reason=%s", r.Box, reason)
			}
			w.Header().Set("Cache-Control", "no-store")
			http.Error(w, "Devbox unavailable", 502)
		},
	}
}

func (g *gateway) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Referrer-Policy", "no-referrer")
	w.Header().Set("X-Frame-Options", "SAMEORIGIN")
	host, _, err := net.SplitHostPort(r.Host)
	if err != nil {
		host = r.Host
	}
	if r.TLS == nil || len(r.TLS.VerifiedChains) == 0 || host == "" || host != r.TLS.ServerName || r.URL.IsAbs() || r.Method == "CONNECT" {
		http.Error(w, "Denied", 403)
		return
	}
	routes := g.snapshot()
	if r.Host == g.domain && r.URL.Path == "/" && r.Method == "GET" {
		w.Header().Set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'")
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		picker.Execute(w, routes)
		return
	}
	t := routes[r.Host]
	if t == nil {
		http.NotFound(w, r)
		return
	}
	origins, upgrades := r.Header.Values("Origin"), r.Header.Values("Upgrade")
	if len(origins) > 1 || len(upgrades) > 1 ||
		((len(origins) > 0 || len(upgrades) > 0 || (r.Method != "GET" && r.Method != "HEAD")) && r.Header.Get("Origin") != "https://"+r.Host) ||
		(len(upgrades) > 0 && !strings.EqualFold(r.Header.Get("Upgrade"), "websocket")) {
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
	defer context.AfterFunc(t.life, cancel)()
	w.Header().Del("Cache-Control") // Preserve T3’s own cache policy on proxied responses.
	t.proxy.ServeHTTP(w, r.WithContext(ctx))
}

func loopback(addr string) bool {
	listen, err := netip.ParseAddrPort(addr)
	return err == nil && listen.Addr().IsLoopback() && listen.Port() != 0
}

func main() {
	domain, addr, file := os.Getenv("BROWSER_DOMAIN"), os.Getenv("BROWSER_LISTEN"), os.Getenv("BROWSER_ROUTES")
	if !regexp.MustCompile(`^[a-z0-9-]+(\.[a-z0-9-]+)+(:[0-9]+)?$`).MatchString(domain) {
		log.Fatal("invalid BROWSER_DOMAIN")
	}
	if !loopback(addr) || file == "" {
		log.Fatal("need a loopback listener and registry")
	}
	dir := os.Getenv("CREDENTIALS_DIRECTORY")
	ca, err := os.ReadFile(dir + "/client-ca.pem")
	pool := x509.NewCertPool()
	if err != nil || !pool.AppendCertsFromPEM(ca) {
		log.Fatal("missing dedicated client CA")
	}
	g := &gateway{domain: domain, file: file}
	g.refresh()
	go func() {
		for range time.Tick(time.Second) {
			g.refresh()
		}
	}()
	s := http.Server{Addr: addr, Handler: g, ErrorLog: silent, ReadHeaderTimeout: 10 * time.Second, IdleTimeout: 60 * time.Second,
		TLSConfig:    &tls.Config{MinVersion: tls.VersionTLS13, ClientAuth: tls.RequireAndVerifyClientCert, ClientCAs: pool},
		TLSNextProto: map[string]func(*http.Server, *tls.Conn, http.Handler){}}
	if s.ListenAndServeTLS(dir+"/server.pem", dir+"/server.key") != nil {
		log.Fatal("HTTPS listener failed")
	}
}
