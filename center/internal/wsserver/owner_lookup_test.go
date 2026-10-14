package wsserver

// Owner-lookup policy tests: a session's recorded eyeID is looked up with 1s
// retries (five attempts in total), and when it cannot be found any connected
// eye of the same agent process — same `${hostID}_${agentPID}_` prefix,
// different project slot — is bound instead and written back to the sheet.

import (
	"context"
	"errors"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/woohahahaaa/wogo/center/internal/protocol"
)

// TestRecordedEyeLookupRetriesUntilEyeConnects pins the retry window: a
// recorded eye that is not connected yet is re-looked-up once per retry step,
// and the send succeeds as soon as it appears.
func TestRecordedEyeLookupRetriesUntilEyeConnects(t *testing.T) {
	// Given — the sheet recorded owner-eye, which is offline; a placeholder
	// same-process eye keeps the process selected.
	s := New(ownerEyeConfig("owner-eye"))
	var sleeps int32
	var wsOwner *websocket.Conn
	s.sleep = func(time.Duration) {
		if atomic.AddInt32(&sleeps, 1) == 3 {
			wsOwner = mustRegisterEye(t, s, protocol.RegisterPayload{Agent: "opencode", HostID: protocol.HostID(testStampedHost), EyeProcessId: 100, ParentProcessId: 9000, Directory: "/a", EyeInstanceID: "owner", EyeID: "owner-eye"})
		}
	}
	mustRegisterEye(t, s, protocol.RegisterPayload{Agent: "opencode", HostID: protocol.HostID(testStampedHost), EyeProcessId: 100, ParentProcessId: 9000, Directory: "/a", EyeInstanceID: "placeholder", EyeID: "test-host_100_5"})
	if !selectTestEye(s, "opencode", 100) {
		t.Fatal("selection failed")
	}

	// When — a command resolves the recorded owner.
	if err := s.SendToPairedEye("S1", protocol.FrameSendMessage, protocol.SendMessagePayload{SessionID: "S1", Type: "reminder", Content: "hi"}); err != nil {
		t.Fatalf("SendToPairedEye: %v", err)
	}

	// Then — the retry loop found the eye on its 4th attempt and the frame went
	// to the owner, not to the placeholder.
	if got := atomic.LoadInt32(&sleeps); got != 3 {
		t.Fatalf("retry sleeps = %d, want 3 (found on the 4th attempt)", got)
	}
	if got := readFrame(t, wsOwner, "recorded owner"); got.Type != protocol.FrameSendMessage {
		t.Fatalf("owner frame type = %q, want send.message", got.Type)
	}
}

// TestRecordedEyeLookupFallsBackToSameProcessSlot pins the fallback rule: when
// the exact recorded eye cannot be found at all, any connected eye of the same
// agent process (same hostID_agentPID prefix, different project slot) is used
// and written back as the session's binding — later sends go straight to it.
func TestRecordedEyeLookupFallsBackToSameProcessSlot(t *testing.T) {
	// Given — the sheet recorded test-host_100_5, which is offline; another
	// slot of the same process is connected.
	var mu sync.Mutex
	binding := "test-host_100_5"
	s := New(Config{
		SessionEye: func(sessionID string) string {
			if sessionID != "S1" {
				return ""
			}
			mu.Lock()
			defer mu.Unlock()
			return binding
		},
		OnSessionEye: func(sessionID, eyeID string) {
			if sessionID != "S1" {
				return
			}
			mu.Lock()
			binding = eyeID
			mu.Unlock()
		},
	})
	var sleeps int32
	s.sleep = func(time.Duration) { atomic.AddInt32(&sleeps, 1) }
	wsSlot := mustRegisterEye(t, s, protocol.RegisterPayload{Agent: "opencode", HostID: protocol.HostID(testStampedHost), EyeProcessId: 100, ParentProcessId: 9000, Directory: "/b", EyeInstanceID: "slot", EyeID: "test-host_100_9"})
	if !selectTestEye(s, "opencode", 100) {
		t.Fatal("selection failed")
	}
	send := func() {
		t.Helper()
		if err := s.SendToPairedEye("S1", protocol.FrameSendMessage, protocol.SendMessagePayload{SessionID: "S1", Type: "reminder", Content: "hi"}); err != nil {
			t.Fatalf("SendToPairedEye: %v", err)
		}
	}

	// When
	send()

	// Then — the same-process eye got the frame and was written back as the
	// session's binding.
	if got := readFrame(t, wsSlot, "same-process fallback"); got.Type != protocol.FrameSendMessage {
		t.Fatalf("fallback frame type = %q, want send.message", got.Type)
	}
	mu.Lock()
	gotBinding := binding
	mu.Unlock()
	if gotBinding != "test-host_100_9" {
		t.Fatalf("binding after fallback = %q, want test-host_100_9", gotBinding)
	}
	if !s.isFallbackSessionEye("S1") {
		t.Fatal("fallback binding was not marked as a guess")
	}
	if got := atomic.LoadInt32(&sleeps); got != int32(eyeLookupAttempts-1) {
		t.Fatalf("retry sleeps = %d, want %d", got, eyeLookupAttempts-1)
	}

	// The write-back skips the wait on the next interaction: a second send
	// reaches the same eye with no further retry steps.
	send()
	if got := readFrame(t, wsSlot, "written-back binding"); got.Type != protocol.FrameSendMessage {
		t.Fatalf("second frame type = %q, want send.message", got.Type)
	}
	if got := atomic.LoadInt32(&sleeps); got != int32(eyeLookupAttempts-1) {
		t.Fatalf("retry sleeps after write-back = %d, want %d (no new lookup wait)", got, eyeLookupAttempts-1)
	}
}

// TestFallbackBoundOwnerNullIsNotAuthoritative pins that a same-process
// fallback binding never gains "session not found" authority: the poll asks
// the fallback eye and its null answer stays ErrOwnerUnreachable — both when
// it is first bound and on the next poll, when it is the recorded owner.
func TestFallbackBoundOwnerNullIsNotAuthoritative(t *testing.T) {
	var mu sync.Mutex
	binding := "test-host_100_5"
	s := New(Config{
		SessionEye: func(sessionID string) string {
			if sessionID != "S1" {
				return ""
			}
			mu.Lock()
			defer mu.Unlock()
			return binding
		},
		OnSessionEye: func(sessionID, eyeID string) {
			if sessionID != "S1" {
				return
			}
			mu.Lock()
			binding = eyeID
			mu.Unlock()
		},
	})
	s.sleep = func(time.Duration) {}
	wsSlot := mustRegisterEye(t, s, protocol.RegisterPayload{Agent: "opencode", HostID: protocol.HostID(testStampedHost), EyeProcessId: 100, ParentProcessId: 9000, Directory: "/b", EyeInstanceID: "slot", EyeID: "test-host_100_9"})
	if !selectTestEye(s, "opencode", 100) {
		t.Fatal("selection failed")
	}

	for attempt := 1; attempt <= 2; attempt++ {
		resCh := make(chan struct {
			sess *protocol.OCSession
			err  error
		}, 1)
		go func() {
			sess, err := s.RequestSessionGetForHost(context.Background(), testStampedHost, "opencode", "S1")
			resCh <- struct {
				sess *protocol.OCSession
				err  error
			}{sess, err}
		}()

		env := readFrame(t, wsSlot, "fallback poll")
		if env.Type != protocol.FrameOCSessionGet {
			t.Fatalf("attempt %d: frame type = %q, want oc.session.get", attempt, env.Type)
		}
		registerOCSessionGetAck(t, wsSlot, env, nil)

		select {
		case res := <-resCh:
			if !errors.Is(res.err, ErrOwnerUnreachable) {
				t.Fatalf("attempt %d: error = %v, want ErrOwnerUnreachable", attempt, res.err)
			}
			if res.sess != nil {
				t.Fatalf("attempt %d: session = %+v, want nil", attempt, res.sess)
			}
		case <-time.After(2 * time.Second):
			t.Fatalf("attempt %d: poll did not settle", attempt)
		}

		mu.Lock()
		gotBinding := binding
		mu.Unlock()
		if gotBinding != "test-host_100_9" {
			t.Fatalf("attempt %d: binding = %q, want test-host_100_9", attempt, gotBinding)
		}
	}
}

// TestFallbackBoundOwnerFoundKeepsSessionDropsProject pins that a FOUND answer
// from a same-process fallback eye is usable for delivery but never rewrites
// the session's project attribution: the fallback slot answers with its OWN
// directory as the session's project (an eye that does not own the session can
// only know its own), and Center must drop those facts so the sheet keeps the
// session's own project instead of re-grouping it under the fallback slot.
func TestFallbackBoundOwnerFoundKeepsSessionDropsProject(t *testing.T) {
	var mu sync.Mutex
	binding := "test-host_100_5"
	s := New(Config{
		SessionEye: func(sessionID string) string {
			if sessionID != "S1" {
				return ""
			}
			mu.Lock()
			defer mu.Unlock()
			return binding
		},
		OnSessionEye: func(sessionID, eyeID string) {
			if sessionID != "S1" {
				return
			}
			mu.Lock()
			binding = eyeID
			mu.Unlock()
		},
	})
	s.sleep = func(time.Duration) {}
	wsSlot := mustRegisterEye(t, s, protocol.RegisterPayload{Agent: "opencode", HostID: protocol.HostID(testStampedHost), EyeProcessId: 100, ParentProcessId: 9000, Directory: "/b", EyeInstanceID: "slot", EyeID: "test-host_100_9"})
	if !selectTestEye(s, "opencode", 100) {
		t.Fatal("selection failed")
	}

	result := make(chan *protocol.OCSession, 1)
	errCh := make(chan error, 1)
	go func() {
		sess, err := s.RequestSessionGetForHost(context.Background(), testStampedHost, "opencode", "S1")
		if err != nil {
			errCh <- err
			return
		}
		result <- sess
	}()

	env := readFrame(t, wsSlot, "fallback poll")
	if env.Type != protocol.FrameOCSessionGet {
		t.Fatalf("frame type = %q, want oc.session.get", env.Type)
	}
	registerOCSessionGetAck(t, wsSlot, env, &protocol.OCSession{
		ID:          "S1",
		Title:       "你好问候",
		Model:       "p/m",
		Project:     "/b",
		ProjectName: "b",
	})

	select {
	case sess := <-result:
		if sess == nil || sess.ID != "S1" {
			t.Fatalf("session = %+v, want S1 from the fallback eye", sess)
		}
		if sess.Project != "" || sess.ProjectName != "" {
			t.Fatalf("fallback answer kept project facts: project=%q projectName=%q, want both dropped", sess.Project, sess.ProjectName)
		}
		if sess.Title != "你好问候" || sess.Model != "p/m" {
			t.Fatalf("delivery facts must survive: %+v", sess)
		}
	case err := <-errCh:
		t.Fatalf("RequestSessionGetForHost: %v", err)
	case <-time.After(2 * time.Second):
		t.Fatal("poll did not settle")
	}
	if !s.isFallbackSessionEye("S1") {
		t.Fatal("fallback binding was not marked as a guess")
	}
}

// TestOwnerAnswerKeepsProjectFacts pins the other half: when the recorded owner
// itself answers, its project facts are the session's own and must pass through.
func TestOwnerAnswerKeepsProjectFacts(t *testing.T) {
	s := New(Config{
		SessionEye: func(sessionID string) string {
			if sessionID != "S1" {
				return ""
			}
			return "test-host_100_9"
		},
	})
	wsOwner := mustRegisterEye(t, s, protocol.RegisterPayload{Agent: "opencode", HostID: protocol.HostID(testStampedHost), EyeProcessId: 100, ParentProcessId: 9000, Directory: "/a", EyeInstanceID: "owner", EyeID: "test-host_100_9"})
	if !selectTestEye(s, "opencode", 100) {
		t.Fatal("selection failed")
	}

	result := make(chan *protocol.OCSession, 1)
	go func() {
		sess, _ := s.RequestSessionGetForHost(context.Background(), testStampedHost, "opencode", "S1")
		result <- sess
	}()

	env := readFrame(t, wsOwner, "owner poll")
	registerOCSessionGetAck(t, wsOwner, env, &protocol.OCSession{
		ID:          "S1",
		Project:     "/a",
		ProjectName: "a",
	})

	select {
	case sess := <-result:
		if sess == nil || sess.Project != "/a" || sess.ProjectName != "a" {
			t.Fatalf("owner answer lost project facts: %+v", sess)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("poll did not settle")
	}
}

// TestRecordedEyeLookupMatchesSlotWithUnderscores pins the same-process match
// when the recorded project slot itself contains underscores: the eyeID cannot
// be split by its last "_", so the prefix must come from the candidate's
// registered host + agent PID.
func TestRecordedEyeLookupMatchesSlotWithUnderscores(t *testing.T) {
	var mu sync.Mutex
	binding := "test-host_100_my_project"
	s := New(Config{
		SessionEye: func(sessionID string) string {
			if sessionID != "S1" {
				return ""
			}
			mu.Lock()
			defer mu.Unlock()
			return binding
		},
		OnSessionEye: func(sessionID, eyeID string) {
			if sessionID != "S1" {
				return
			}
			mu.Lock()
			binding = eyeID
			mu.Unlock()
		},
	})
	s.sleep = func(time.Duration) {}
	wsSlot := mustRegisterEye(t, s, protocol.RegisterPayload{Agent: "opencode", HostID: protocol.HostID(testStampedHost), AgentPID: 100, EyeProcessId: 100, ParentProcessId: 9000, Directory: "/b", EyeInstanceID: "slot", EyeID: "test-host_100_other"})
	if !selectTestEye(s, "opencode", 100) {
		t.Fatal("selection failed")
	}

	if err := s.SendToPairedEye("S1", protocol.FrameSendMessage, protocol.SendMessagePayload{SessionID: "S1", Type: "reminder", Content: "hi"}); err != nil {
		t.Fatalf("SendToPairedEye: %v", err)
	}
	if got := readFrame(t, wsSlot, "same-process fallback"); got.Type != protocol.FrameSendMessage {
		t.Fatalf("fallback frame type = %q, want send.message", got.Type)
	}
	mu.Lock()
	defer mu.Unlock()
	if binding != "test-host_100_other" {
		t.Fatalf("binding = %q, want test-host_100_other", binding)
	}
}
