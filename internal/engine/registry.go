package engine

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/distribution/reference"
)

const (
	msgRegistryInvalid     = "Enter a registry host, a username and a password or token."
	msgRegistryUnavailable = "Cannot open registry credentials. Check systemd-creds and the NAS host key."
	msgRegistryChanged     = "Registry credentials changed. Refresh the list and try again."
	msgRegistryAccess      = "Cannot pull the image. Check the registry, image name and access token."
)

type registryEntry struct {
	User       string `json:"username"`
	Ciphertext []byte `json:"ciphertext"`
}
type registryForm struct {
	Host     string `json:"host"`
	Username string `json:"username"`
	Password string `json:"password,omitempty"`
	Revision string `json:"revision"`
}

type registryVault struct {
	path   string
	crypt  func(context.Context, string, string, []byte) ([]byte, error)
	mu     sync.Mutex
	leases map[*registryLease]bool
}
type registryLease struct {
	host   string
	cancel context.CancelFunc
}

func credential(ctx context.Context, mode, host string, input []byte) ([]byte, error) {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	args := []string{"--name=panasms-containers-" + fingerprint(host)}
	if mode == "encrypt" {
		args = append(args, "--with-key=host")
	}
	cmd := exec.CommandContext(ctx, "systemd-creds", append(args, mode, "-", "-")...)
	cmd.Stdin = bytes.NewReader(input)
	out, err := cmd.Output()
	if err != nil || len(out) == 0 {
		return nil, errors.New(msgRegistryUnavailable)
	}
	return out, nil
}
func (v *registryVault) read() (map[string]registryEntry, error) {
	entries := map[string]registryEntry{}
	data, err := os.ReadFile(v.path)
	if os.IsNotExist(err) {
		return entries, nil
	}
	if err != nil || json.Unmarshal(data, &entries) != nil || entries == nil {
		return nil, errors.New(msgRegistryUnavailable)
	}
	return entries, nil
}
func (v *registryVault) list() ([]registryForm, error) {
	v.mu.Lock()
	defer v.mu.Unlock()
	entries, err := v.read()
	if err != nil {
		return nil, err
	}
	items := make([]registryForm, 0, len(entries))
	for host, entry := range entries {
		items = append(items, registryForm{Host: host, Username: entry.User, Revision: fingerprint(entry)})
	}
	sort.Slice(items, func(i, j int) bool { return items[i].Host < items[j].Host })
	return items, nil
}
func (v *registryVault) change(ctx context.Context, form registryForm, remove bool) error {
	host := strings.ToLower(strings.TrimSpace(form.Host))
	ref, err := reference.ParseNormalizedNamed(host + "/scope/probe")
	if err != nil || reference.Domain(ref) != host || reference.Path(ref) != "scope/probe" || len(host) > 253 || strings.TrimSpace(form.Username) == "" || len(form.Username) > 256 || (!remove && (form.Password == "" || len(form.Password) > 8192)) {
		return errors.New(msgRegistryInvalid)
	}
	v.mu.Lock()
	defer v.mu.Unlock()
	entries, err := v.read()
	if err != nil {
		return err
	}
	current, exists := entries[host]
	if (exists && fingerprint(current) != form.Revision) || (!exists && (remove || form.Revision != "")) {
		return errors.New(msgRegistryChanged)
	}
	if remove {
		delete(entries, host)
	} else {
		input, _ := json.Marshal(map[string]string{"serveraddress": host, "username": form.Username, "password": form.Password})
		encrypted, err := v.crypt(ctx, "encrypt", host, input)
		if err != nil {
			return err
		}
		entries[host] = registryEntry{form.Username, encrypted}
	}
	// Directory sync can fail after rename. Cancel even when persistence reports an error.
	for lease := range v.leases {
		if lease.host == host {
			lease.cancel()
		}
	}
	if atomic(v.path, entries) != nil {
		return errors.New(msgRegistryUnavailable)
	}
	return nil
}

// Scope each credential to one exact Docker registry and cancel outstanding
// requests when the administrator replaces or removes it.
func (v *registryVault) authorize(ctx context.Context, image string) (context.Context, string, func(), error) {
	ref, err := reference.ParseNormalizedNamed(image)
	if err != nil {
		return nil, "", nil, errors.New(msgImageReference)
	}
	host := strings.ToLower(reference.Domain(ref))
	v.mu.Lock()
	defer v.mu.Unlock()
	entries, err := v.read()
	if err != nil {
		return nil, "", nil, err
	}
	entry, ok := entries[host]
	if !ok {
		return ctx, "", func() {}, nil
	}
	secret, err := v.crypt(ctx, "decrypt", host, entry.Ciphertext)
	if err != nil {
		return nil, "", nil, err
	}
	ctx, cancel := context.WithCancel(ctx)
	lease := &registryLease{host, cancel}
	v.leases[lease] = true
	release := func() {
		v.mu.Lock()
		defer v.mu.Unlock()
		cancel()
		delete(v.leases, lease)
	}
	return ctx, base64.URLEncoding.EncodeToString(secret), release, nil
}
func newRegistryVault(root string) *registryVault {
	return &registryVault{path: filepath.Join(root, "registry.json"), crypt: credential, leases: map[*registryLease]bool{}}
}

func (e *Engine) remotePlatform(ctx context.Context, image string) (PlatformCheck, error) {
	ctx, header, done, err := e.registry.authorize(ctx, image)
	if err != nil {
		return PlatformCheck{}, err
	}
	defer done()
	result, err := e.docker.remotePlatform(ctx, image, header)
	if err != nil && header != "" {
		return result, errors.New(msgRegistryAccess)
	}
	return result, err
}

func (e *Engine) pull(ctx context.Context, image, platform string) error {
	ctx, header, done, err := e.registry.authorize(ctx, image)
	if err != nil {
		return err
	}
	defer done()
	if header == "" {
		args := []string{"docker", "pull"}
		if platform != "" {
			args = append(args, "--platform", platform)
		}
		_, err := command(ctx, "", append(args, image)...)
		return err
	}
	ref, err := reference.ParseNormalizedNamed(image)
	if err != nil {
		return errors.New(msgImageReference)
	}
	params := url.Values{"fromImage": {ref.Name()}}
	switch tag := ref.(type) {
	case reference.Digested:
		params.Set("tag", tag.Digest().String())
	case reference.Tagged:
		params.Set("tag", tag.Tag())
	default:
		params.Set("tag", "latest")
	}
	if platform != "" {
		params.Set("platform", platform)
	}
	req, err := http.NewRequestWithContext(ctx, "POST", "http://docker/images/create?"+params.Encode(), nil)
	if err != nil {
		return err
	}
	req.Header.Set("X-Registry-Auth", header)
	client := *e.docker.Client
	client.Timeout = 0
	client.CheckRedirect = noRedirect
	resp, err := client.Do(req)
	if err != nil {
		return errors.New(msgRegistryAccess)
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		return errors.New(msgRegistryAccess)
	}
	decoder := json.NewDecoder(resp.Body)
	for n := 0; ; n++ {
		var item struct {
			Error       string
			ErrorDetail *struct{ Message string }
		}
		err = decoder.Decode(&item)
		if err == io.EOF && n > 0 {
			return nil
		}
		if err != nil || item.Error != "" || item.ErrorDetail != nil {
			return errors.New(msgRegistryAccess)
		}
	}
}
func noRedirect(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
