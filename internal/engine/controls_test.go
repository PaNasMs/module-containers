package engine

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func testVault(t *testing.T) *registryVault {
	t.Helper()
	v := newRegistryVault(t.TempDir())
	v.crypt = func(_ context.Context, mode, host string, data []byte) ([]byte, error) {
		for i := range data {
			data[i] ^= 0x40
		}
		return data, nil
	}
	return v
}
func TestRegistryScopeRotationAndRevocation(t *testing.T) {
	v := testVault(t)
	ctx := context.Background()
	f := registryForm{Host: "registry.example:5000", Username: "test", Password: "fixture-only"}
	for _, host := range []string{"", "https://registry.example", "registry.example/team", "registry.example/../test", "registry.example:5000/", "user@registry.example"} {
		invalid := f
		invalid.Host = host
		if v.change(ctx, invalid, false) == nil {
			t.Fatal(host)
		}
	}
	for _, host := range []string{"docker.io", f.Host} {
		copy := f
		copy.Host = host
		if err := v.change(ctx, copy, false); err != nil {
			t.Fatal(err)
		}
	}
	if v.change(ctx, f, false) == nil {
		t.Fatal("unreviewed replacement")
	}
	entries, err := v.list()
	if err != nil || len(entries) != 2 || entries[1].Host != f.Host {
		t.Fatal(entries, err)
	}
	raw, _ := json.Marshal(entries)
	stored, err := os.ReadFile(v.path)
	if err != nil || strings.Contains(string(raw), "password") || strings.Contains(string(stored), f.Password) {
		t.Fatal("credential was exposed", err)
	}
	for _, image := range []string{"registry.example/image", "registry.example:5001/image", "registry.example.invalid:5000/image"} {
		_, header, done, err := v.authorize(ctx, image)
		if err != nil || header != "" {
			t.Fatal(image, err)
		}
		done()
	}
	hub, header, doneHub, err := v.authorize(ctx, "alpine")
	if err != nil || header == "" {
		t.Fatal(err)
	}
	defer doneHub()
	ref := f.Host + "/repo/app:1"
	req, header, done, err := v.authorize(ctx, ref)
	if err != nil || header == "" {
		t.Fatal(err)
	}
	defer done()
	rotated := entries[1]
	rotated.Password = "replacement"
	if err := v.change(ctx, rotated, false); err != nil || req.Err() == nil || hub.Err() != nil {
		t.Fatal("cancel wrong request", err)
	}
	if v.change(ctx, entries[1], true) == nil {
		t.Fatal("removed new credentials from stale form")
	}
	current, _ := v.list()
	req, _, done, err = v.authorize(ctx, ref)
	if err != nil {
		t.Fatal(err)
	}
	defer done()
	if err := v.change(ctx, current[1], true); err != nil || req.Err() == nil {
		t.Fatal("revocation", err)
	}
	_, header, done, err = v.authorize(ctx, ref)
	if err != nil || header != "" {
		t.Fatal("used revoked secret", err)
	}
	done()
}
func TestRegistryCancelsLeaseOnWriteError(t *testing.T) {
	for _, remove := range []bool{false, true} {
		v := testVault(t)
		ctx := context.Background()
		form := registryForm{Host: "registry.example", Username: "test", Password: "fixture-only"}
		if err := v.change(ctx, form, false); err != nil {
			t.Fatal(err)
		}
		items, err := v.list()
		if err != nil || len(items) != 1 {
			t.Fatal(err)
		}
		req, _, done, err := v.authorize(ctx, form.Host+"/image")
		if err != nil {
			t.Fatal(err)
		}
		defer done()
		if err := os.Mkdir(v.path+".tmp", 0700); err != nil {
			t.Fatal(err)
		}
		form.Revision = items[0].Revision
		form.Password = "replacement"
		if err := v.change(ctx, form, remove); err == nil || req.Err() == nil {
			t.Fatal("request still active after write error", remove, err)
		}
	}
}

func TestAuthenticatedPullAndPreflight(t *testing.T) {
	v := testVault(t)
	ctx := context.Background()
	form := registryForm{Host: "registry.example", Username: "test", Password: "fixture-only"}
	if err := v.change(ctx, form, false); err != nil {
		t.Fatal(err)
	}
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		header := r.Header.Get("X-Registry-Auth")
		if r.URL.Path == "/info" {
			if header != "" {
				t.Error("credential outside registry API")
			}
			io.WriteString(w, `{"OSType":"linux","Architecture":"arm64"}`)
			return
		}
		decoded, _ := base64.URLEncoding.DecodeString(header)
		if !strings.Contains(string(decoded), form.Password) {
			t.Error("missing secret")
		}
		switch r.URL.Path {
		case "/distribution/registry.example/team/image/json":
			io.WriteString(w, `{"Platforms":[{"os":"linux","architecture":"arm64"}]}`)
		case "/images/create":
			if r.URL.Query().Get("fromImage") != "registry.example/team/image" || r.URL.Query().Get("platform") != "linux/arm64" {
				t.Error("unexpected request")
			}
			switch r.URL.Query().Get("tag") {
			case "latest":
				io.WriteString(w, `{"status":"downloaded"}`)
			case "fail":
				io.WriteString(w, `{"error":"fixture-only"}`)
			default:
				t.Error("wrong tag")
			}
		default:
			t.Error(r.URL.Path)
		}
	}))
	defer api.Close()
	e := &Engine{registry: v, docker: &Docker{Client: &http.Client{Transport: rewriteHost{api.URL}}}}
	image := "registry.example/team/image"
	if p, err := e.remotePlatform(ctx, image); err != nil || p.Status != "compatible" {
		t.Fatal(p, err)
	}
	if err := e.pull(ctx, image, "linux/arm64"); err != nil {
		t.Fatal(err)
	}
	if err := e.pull(ctx, image+":fail", "linux/arm64"); err == nil || err.Error() != msgRegistryAccess {
		t.Fatal(err)
	}
	e.docker.Client = &http.Client{Transport: failingTransport{}}
	if err := e.pull(ctx, image, ""); err == nil || err.Error() != msgRegistryAccess {
		t.Fatal(err)
	}
}
func TestConsoleBoundaries(t *testing.T) {
	e, err := Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	id := strings.Repeat("a", 64)
	e.docker.Client = &http.Client{Transport: failingTransport{}}
	run := func(target, command string) *httptest.ResponseRecorder {
		w := httptest.NewRecorder()
		e.console(w, httptest.NewRequest("POST", "/console", strings.NewReader(fmt.Sprintf(`{"id":%q,"command":%q}`, target, command))))
		return w
	}
	if run("short", "id").Code != 400 || run(id, "sh").Code != 400 || run(id, "df;id").Code != 400 || run(id, "pwd").Code != 502 {
		t.Fatal("invalid command, target or connection failure")
	}
	for _, path := range []string{"/console", "/registries", "/registries/save", "/registries/remove"} {
		w := httptest.NewRecorder()
		e.Handler(map[string]bool{}).ServeHTTP(w, httptest.NewRequest("POST", path+"?user=member", nil))
		if w.Code != 403 {
			t.Fatal(path, w.Code)
		}
	}
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { io.WriteString(w, `{"State":{"Running":true}}`) }))
	defer api.Close()
	e.docker.Client = &http.Client{Transport: rewriteHost{api.URL}}
	path := t.TempDir()
	t.Setenv("PATH", path)
	script := "#!/bin/sh\n[ \"$*\" = \"exec " + id + " df -h\" ] || exit 1\nprintf '%70000s' x\n"
	if err := os.WriteFile(filepath.Join(path, "docker"), []byte(script), 0700); err != nil {
		t.Fatal(err)
	}
	got := run(id, "df")
	var result struct {
		Text    string
		Limited bool
	}
	if got.Code != 200 || json.Unmarshal(got.Body.Bytes(), &result) != nil || !result.Limited || len(result.Text) != 65536 {
		t.Fatal(got.Code, result.Limited, len(result.Text))
	}
}
func TestContainerLimits(t *testing.T) {
	a := Action{Image: "test", CPU: 125, Memory: 256}
	raw, err := imageCompose(a)
	if err != nil || !strings.Contains(string(raw), `"cpus":1.25`) || !strings.Contains(string(raw), `"mem_limit":268435456`) {
		t.Fatal(string(raw), err)
	}
	for _, limits := range [][2]int{{0, -1}, {-1, 0}, {102401, 0}, {0, 5}, {0, 1048577}} {
		a.CPU, a.Memory = limits[0], limits[1]
		if _, err := imageCompose(a); err == nil {
			t.Fatal(limits)
		}
	}
}
