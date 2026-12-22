package engine

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestComposeInputsCannotLoadHostFiles(t *testing.T) {
	for _, src := range []string{"include: [/etc/private]\nservices: {}", "x-template: &template {env_file: /etc/private}\nservices: {web: {<<: *template}}", "services: {web: {extends: {file: /etc/private}}}", "services: {web: {image: example}}\nsecrets: {token: {file: /etc/private}}", "services: {web: {provider: {type: command}}}"} {
		if checkSource(src, "") == nil {
			t.Errorf("accepted unsupported source %s", src)
		}
	}
	if checkSource("services: {web: {image: nginx}}", "COMPOSE_FILE=/other") == nil {
		t.Fatal("accepted CLI control variable")
	}
}
func TestComposeSourceAndLegacyRevision(t *testing.T) {
	dir := t.TempDir()
	s := savedWorkspace{projectDraft: projectDraft{Compose: "# a comment\nservices: {}\n", Env: "TAG=test"}, Config: map[string]any{"literal": "$TAG"}}
	if err := atomic(filepath.Join(dir, "compose.json"), s.Config); err != nil {
		t.Fatal(err)
	}
	old, r1, err := readProject(dir)
	if err != nil || !strings.Contains(old.Compose, "$$TAG") {
		t.Fatal(old, r1, err)
	}
	if err = atomic(filepath.Join(dir, "workspace.json"), s); err != nil {
		t.Fatal(err)
	}
	got, r2, err := readProject(dir)
	if err != nil || r1 == r2 || got.Compose != s.Compose || got.Env != s.Env {
		t.Fatal(got, r2, err)
	}
	if b, _ := json.Marshal(literalConfig(got.Config)); !strings.Contains(string(b), "$$TAG") {
		t.Fatal(string(b))
	}
	if stat, err := os.Stat(filepath.Join(dir, "workspace.json")); err != nil || stat.Mode().Perm() != 0600 {
		t.Fatal(err)
	}
}

func TestInstalledComposePlan(t *testing.T) {
	if os.Getenv("PANASMS_COMPOSE_QA") != "1" {
		t.Skip("requires installed Docker and Compose")
	}
	engine, err := Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	draft := Action{Target: "panasms-editor-preflight-qa", Env: "TAG=alpine", Directory: dir, Compose: "# retain\nx-base: &base\n  image: nginx:${TAG}\nservices:\n  web:\n    <<: *base\n    volumes: ['./:/data:ro']\n    ports: ['127.0.0.1:37521:80']\n"}
	out, plan, err := engine.prepareProject(context.Background(), draft)
	if err != nil {
		t.Fatal(err)
	}
	_, again, err := engine.prepareProject(context.Background(), draft)
	if err != nil || plan.Token != again.Token {
		t.Fatal("unstable plan", err)
	}
	if len(plan.Services) != 1 || plan.Services[0].Image != "nginx:alpine" || !strings.Contains(plan.Services[0].Mounts[0], dir) {
		t.Fatalf("unexpected plan: %+v", plan)
	}
	draft.Plan = "obsolete"
	if err = engine.applyProject(context.Background(), draft); err == nil {
		t.Fatal("stale plan accepted")
	}
	if _, err = os.Stat(filepath.Join(engine.root, "projects", draft.Target)); !os.IsNotExist(err) {
		t.Fatal("stale plan created project")
	}
	if out.Compose != draft.Compose {
		t.Fatal("original source changed")
	}
}

func TestComposeImagePlanUsesLocalStore(t *testing.T) {
	calls := 0
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls++
		switch r.URL.Path {
		case "/images/local/json":
			io.WriteString(w, `{"Id":"sha256:demo","Os":"linux","Architecture":"arm64"}`)
		case "/images/missing/json":
			w.WriteHeader(404)
			io.WriteString(w, `{"message":"absent"}`)
		case "/images/broken/json":
			w.WriteHeader(500)
			io.WriteString(w, `{"message":"daemon unavailable"}`)
		default:
			t.Errorf("Unexpected read or registry access: %s", r.URL.Path)
		}
	}))
	defer api.Close()
	e := &Engine{docker: &Docker{Client: &http.Client{Transport: rewriteHost{api.URL}}}}
	host := Platform{OS: "linux", Architecture: "arm64"}
	svc := func(ref string) map[string]any { return map[string]any{"image": ref} }
	images, err := e.inspectProjectImages(context.Background(), map[string]any{"one": svc("local"), "two": svc("local"), "three": svc("missing")}, host)
	if err != nil || calls != 2 || len(images) != 2 || images[0].Status != "compatible" || images[1].Status != "missing" {
		t.Fatal(images, calls, err)
	}
	if _, err = e.docker.planImage(context.Background(), "broken", host); err == nil {
		t.Fatal("infrastructure error treated as missing")
	}
}

type rewriteHost struct{ base string }

func (r rewriteHost) RoundTrip(req *http.Request) (*http.Response, error) {
	clone := req.Clone(req.Context())
	parsed, _ := url.Parse(r.base)
	clone.URL.Host = parsed.Host
	return http.DefaultTransport.RoundTrip(clone)
}

func TestUnavailableRegistryLeavesProjectUnstarted(t *testing.T) {
	var verified []string
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/info":
			io.WriteString(w, `{"OSType":"linux","Architecture":"aarch64"}`)
		case "/distribution/first/json":
			verified = append(verified, "first")
			io.WriteString(w, `{"Platforms":[{"os":"linux","architecture":"arm64"}]}`)
		case "/distribution/absent/json":
			verified = append(verified, "absent")
			w.WriteHeader(404)
			io.WriteString(w, `{"message":"manifest unknown"}`)
		default:
			t.Errorf("unexpected endpoint %s", r.URL.Path)
		}
	}))
	defer api.Close()
	e, err := Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	e.docker.Client = &http.Client{Transport: rewriteHost{api.URL}}
	_, err = e.resolveProjectImages(context.Background(), "qa", []planImage{{Reference: "absent", Status: "missing"}, {Reference: "first", Status: "missing"}, {Reference: "wrong-arch", Status: "incompatible"}})
	if err == nil || !strings.Contains(err.Error(), "absent: Docker: manifest unknown") || !strings.Contains(err.Error(), "wrong-arch") || strings.Join(verified, ",") != "absent,first" {
		t.Fatal(verified, err)
	}
}

func TestComposeCannotReserveHostDevices(t *testing.T) {
	config := map[string]any{}
	if err := json.Unmarshal([]byte(`{"services":{"gpu":{"image":"app","deploy":{"resources":{"reservations":{"devices":[{"capabilities":["gpu"]}]}}}}}}`), &config); err != nil {
		t.Fatal(err)
	}
	if err := validateCompose(config); err == nil {
		t.Fatal("accepted a host device reservation")
	}
}

func TestExpiredRegistryPhaseReportsUncheckedImages(t *testing.T) {
	e, err := Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	err = e.checkProjectRegistries(ctx, "qa", []planImage{{Reference: "one", Status: "missing"}, {Reference: "two", Status: "missing"}})
	if !errors.Is(err, context.Canceled) || !strings.Contains(err.Error(), "one: registry check incomplete") || !strings.Contains(err.Error(), "two: registry check incomplete") {
		t.Fatal(err)
	}
}

func TestWorkspaceRevisionKeepsOnlyLastSuccessfulLaunch(t *testing.T) {
	dir := t.TempDir()
	e, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	name := "qa-project"
	root := filepath.Join(dir, "projects", name)
	if err := os.Mkdir(root, 0700); err != nil {
		t.Fatal(err)
	}
	ref := "web:latest"
	id1 := "sha256:" + strings.Repeat("a", 64)
	id2 := "sha256:" + strings.Repeat("b", 64)
	draft := projectDraft{Compose: "services: {web: {image: web:latest}}", Env: "TOKEN=fixture"}
	first := savedWorkspace{projectDraft: draft, Config: map[string]any{"services": map[string]any{"web": map[string]any{"image": ref}}}, ImageIDs: map[string]string{ref: id1}}
	next := first
	next.ImageIDs = map[string]string{ref: id2}
	next.Previous = previousRevision(first, next)
	if next.Previous == nil || next.Previous.ImageIDs[ref] != id1 {
		t.Fatal("tag movement lost rollback")
	}
	t.Setenv("PATH", dir)
	if err := os.WriteFile(filepath.Join(dir, "docker"), []byte("#!/bin/sh\nexit 1\n"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := e.launchWorkspace(context.Background(), name, next); err == nil {
		t.Fatal("accepted failed start")
	}
	pending, revision, err := readProject(root)
	if err != nil || !pending.Pending || previousRevision(pending, first).ImageIDs[ref] != id1 {
		t.Fatal("lost prior release after failure", err)
	}
	if err := os.WriteFile(filepath.Join(dir, "docker"), []byte("#!/bin/sh\nexit 0\n"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := e.launchWorkspace(context.Background(), name, pending); err != nil {
		t.Fatal(err)
	}
	live, current, err := readProject(root)
	if err != nil || live.Pending || current == revision || live.ImageIDs[ref] != id2 || previousRevision(live, next).ImageIDs[ref] != id1 {
		t.Fatal("retry changed rollback point", err)
	}
	if previousRevision(live, first).ImageIDs[ref] != id2 {
		t.Fatal("rollback should retain the outgoing version")
	}
}

func TestRestoreUsesPreviousConfigurationAndImageID(t *testing.T) {
	dir := t.TempDir()
	e, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	root := filepath.Join(dir, "projects", "qa-web")
	if err := os.Mkdir(root, 0700); err != nil {
		t.Fatal(err)
	}
	ref := "web:latest"
	id1 := "sha256:" + strings.Repeat("a", 64)
	id2 := "sha256:" + strings.Repeat("b", 64)
	config := map[string]any{"services": map[string]any{"web": map[string]any{"image": ref}}}
	draft := projectDraft{Compose: "services: {web: {image: web:latest}}", Env: "VALUE=old"}
	prior := savedWorkspace{projectDraft: draft, Config: config, ImageIDs: map[string]string{ref: id1}}
	live := prior
	live.Env = "VALUE=new"
	live.ImageIDs = map[string]string{ref: id2}
	live.Previous = previousRevision(prior, live)
	if err := atomic(filepath.Join(root, "workspace.json"), live); err != nil {
		t.Fatal(err)
	}
	_, revision, _ := readProject(root)
	t.Setenv("PATH", dir)
	const output = `{"services":{"web":{"image":"web:latest"}}}`
	if err := os.WriteFile(filepath.Join(dir, "docker"), []byte("#!/bin/sh\nprintf '%s' '"+output+"'\n"), 0700); err != nil {
		t.Fatal(err)
	}
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/containers/json":
			io.WriteString(w, "[]")
		case "/info":
			io.WriteString(w, `{"OSType":"linux","Architecture":"arm64","DockerRootDir":"/var/lib/docker"}`)
		case "/images/" + id1 + "/json":
			io.WriteString(w, `{"Id":"`+id1+`","Os":"linux","Architecture":"arm64"}`)
		case "/images/" + ref + "/json":
			io.WriteString(w, `{"Id":"`+id2+`","Os":"linux","Architecture":"arm64"}`)
		default:
			t.Errorf("unexpected registry or image request: %s", r.URL.Path)
		}
	}))
	defer api.Close()
	e.docker.Client = &http.Client{Transport: rewriteHost{api.URL}}
	ctx := context.Background()
	a := Action{Rollback: true, Revision: revision, Target: "qa-web", Compose: "must not be used"}
	restored, plan, err := e.prepareProject(ctx, a)
	if err != nil || !plan.Rollback || restored.Env != prior.Env || plan.Images[0].ID != id1 || plan.Services[0].Change != "update" {
		t.Fatal(plan, err)
	}
	update := Action{Refresh: true, Target: a.Target, Revision: revision, Compose: draft.Compose, Env: live.Env}
	_, newPlan, err := e.prepareProject(ctx, update)
	if err != nil || newPlan.Images[0].Status != "refresh" || newPlan.Services[0].Change != "update" {
		t.Fatal(newPlan, err)
	}
	a.Plan = newPlan.Token
	if err := e.applyProject(ctx, a); err == nil {
		t.Fatal("used refresh plan for rollback")
	}
	a.Plan = plan.Token
	if err := e.applyProject(ctx, a); err != nil {
		t.Fatal(err)
	}
	after, _, err := readProject(root)
	if err != nil || after.Env != prior.Env || after.ImageIDs[ref] != id1 || after.Previous.ImageIDs[ref] != id2 {
		t.Fatal("restored wrong release", err)
	}
	if err := e.applyProject(ctx, a); err == nil {
		t.Fatal("stale rollback succeeded")
	}
	runtime, err := os.ReadFile(filepath.Join(root, "runtime.compose.json"))
	if err != nil || !strings.Contains(string(runtime), id1) || strings.Contains(string(runtime), ref) {
		t.Fatal("runtime follows mutable tag")
	}
	if _, err := pinnedServices(config["services"].(map[string]any), map[string]string{ref: "wrong"}); err == nil {
		t.Fatal("unverified image ID")
	}
}

func TestRefreshPreflightsRegistryBeforePull(t *testing.T) {
	dir := t.TempDir()
	e, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	marker := filepath.Join(dir, "pulled")
	t.Setenv("PATH", dir)
	script := "#!/bin/sh\n[ \"$*\" = \"pull --platform linux/arm64 registry.example/web:latest\" ] || exit 1\n: > '" + marker + "'\n"
	if err := os.WriteFile(filepath.Join(dir, "docker"), []byte(script), 0700); err != nil {
		t.Fatal(err)
	}
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/info":
			io.WriteString(w, `{"OSType":"linux","Architecture":"arm64"}`)
		case "/distribution/registry.example/web:latest/json":
			io.WriteString(w, `{"Platforms":[{"os":"linux","architecture":"arm64"}]}`)
		case "/distribution/registry.example/unavailable:latest/json":
			w.WriteHeader(404)
		case "/images/registry.example/web:latest/json":
			if _, err := os.Stat(marker); err != nil {
				t.Error("verified local ID before pulling")
			}
			io.WriteString(w, `{"Id":"new-image","Os":"linux","Architecture":"arm64"}`)
		default:
			t.Error(r.URL.Path)
		}
	}))
	defer api.Close()
	e.docker.Client = &http.Client{Transport: rewriteHost{api.URL}}
	image := planImage{Reference: "registry.example/web:latest", Status: "refresh", ID: "old-image"}
	ctx := context.Background()
	if _, err := e.resolveProjectImages(ctx, "qa", []planImage{image, {Reference: "registry.example/unavailable:latest", Status: "missing"}}); err == nil {
		t.Fatal("ignored registry failure")
	}
	if _, err := os.Stat(marker); !os.IsNotExist(err) {
		t.Fatal("pulled before all checks passed")
	}
	ids, err := e.resolveProjectImages(ctx, "qa", []planImage{image})
	if err != nil || ids[image.Reference] != "new-image" {
		t.Fatal(ids, err)
	}
}

func TestInstalledWorkspaceRollback(t *testing.T) {
	if os.Getenv("PANASMS_COMPOSE_ROLLBACK_QA") != "1" {
		t.Skip("requires a disposable Docker host with a local alpine:latest image")
	}
	e, err := Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	name := "panasms-rollback-" + fingerprint(e.root)[:12]
	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()
	dir := filepath.Join(e.root, "projects", name)
	a := Action{Target: name, Compose: "services:\n  web:\n    image: alpine:latest\n    command: [sleep, '180']\n    network_mode: none\n    mem_limit: 64m\n    cpus: 0.25\n    environment:\n      QA_VERSION: ${QA_VERSION}\n      LITERAL: $$NOT_SET\n", Env: "QA_VERSION=first"}
	for i := range 3 {
		if i > 0 {
			_, revision, err := readProject(dir)
			if err != nil {
				t.Fatal(err)
			}
			a.Revision = revision
			a.Env = "QA_VERSION=second"
			a.Rollback = i == 2
		}
		_, plan, err := e.prepareProject(ctx, a)
		if err != nil {
			t.Fatal(err)
		}
		if len(plan.Images) != 1 || plan.Images[0].Status != "compatible" {
			t.Fatal("requires a local compatible alpine:latest image")
		}
		if i == 0 {
			t.Cleanup(func() {
				if _, err := os.Stat(filepath.Join(dir, "workspace.json")); err == nil {
					cleanup, stop := context.WithTimeout(context.Background(), 30*time.Second)
					defer stop()
					if err := e.compose(cleanup, name, "down", "--timeout", "3"); err != nil {
						t.Error(err)
					}
				}
			})
		}
		a.Plan = plan.Token
		if err := e.applyProject(ctx, a); err != nil {
			t.Fatal(err)
		}
		var running []Container
		if err := e.docker.Call(ctx, "GET", "/containers/json", nil, &running); err != nil {
			t.Fatal(err)
		}
		id := ""
		for _, c := range running {
			if c.Labels["com.docker.compose.project"] == name {
				id = c.ID
			}
		}
		if id == "" {
			t.Fatal("test container missing")
		}
		literal, err := command(ctx, "", "docker", "exec", id, "printenv", "LITERAL")
		if err != nil || strings.TrimSpace(literal) != "$NOT_SET" {
			t.Fatal(i, literal, err)
		}
		value, err := command(ctx, "", "docker", "exec", id, "printenv", "QA_VERSION")
		if err != nil || strings.TrimSpace(value) != []string{"first", "second", "first"}[i] {
			t.Fatal(i, value, err)
		}
	}
}
