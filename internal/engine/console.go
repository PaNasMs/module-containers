package engine

import (
	"context"
	"errors"
	"net/http"
	"regexp"
	"time"

	"github.com/PaNasMs/module-sdk/maintenance"
)

var fullContainerID = regexp.MustCompile(`^[a-f0-9]{64}$`)
var diagnostics = map[string][]string{
	"id":    {"id"},
	"pwd":   {"pwd"},
	"uname": {"uname", "-a"},
	"df":    {"df", "-h"},
	"date":  {"date", "-u"},
}

const (
	msgDiagnostic        = "Choose a running container and a listed command."
	msgDiagnosticFailed  = "Cannot run the command. Check the Docker connection, container state and installed tools."
	msgDiagnosticTimeout = "The console stopped waiting. Check the container before running another command."
)

func (e *Engine) console(w http.ResponseWriter, r *http.Request) {
	var payload struct {
		ID      string `json:"id"`
		Command string `json:"command"`
	}
	if !decode(w, r, &payload) {
		return
	}
	args, ok := diagnostics[payload.Command]
	if !ok || !fullContainerID.MatchString(payload.ID) {
		failure(w, 400, errors.New(msgDiagnostic))
		return
	}
	e.mu.Lock()
	if e.busy {
		e.mu.Unlock()
		failure(w, 409, errors.New(msgBusy))
		return
	}
	e.busy = true
	e.mu.Unlock()
	defer func() { e.mu.Lock(); e.busy = false; e.mu.Unlock() }()
	if m, err := e.migration(); err != nil || m != nil {
		failure(w, 409, errors.New("Storage transfer requires recovery before other changes"))
		return
	}
	release, err := maintenance.Acquire()
	if err != nil {
		failure(w, 409, err)
		return
	}
	defer release()
	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
	defer cancel()
	var status struct {
		State struct{ Running, Paused, Restarting bool }
	}
	if err := e.docker.Call(ctx, "GET", "/containers/"+payload.ID+"/json", nil, &status); err != nil {
		failure(w, 502, errors.New(msgDiagnosticFailed))
		return
	}
	if !status.State.Running || status.State.Paused || status.State.Restarting {
		failure(w, 409, errors.New(msgDiagnostic))
		return
	}
	text, err := command(ctx, "", append([]string{"docker", "exec", payload.ID}, args...)...)
	if ctx.Err() != nil {
		failure(w, 504, errors.New(msgDiagnosticTimeout))
		return
	}
	if err != nil {
		failure(w, 502, errors.New(msgDiagnosticFailed))
		return
	}
	output(w, 200, map[string]any{"text": text, "limited": len(text) >= 64<<10})
}
