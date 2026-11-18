package app

// 等回执回归：sendRemind 走 SendToPairedEyeRequest（与 /api/session/test/send
// 同一链路），EYE 协同错误的 correlated error 必须变成 SendRemind 的 error，
// 画布「判断发送结果」（success==true 规则）与失败计数链才拿得到 false。
// 搭法参考 wsserver/correlated_test.go（注册测眼睛 + 读帧 + 回 EventError）。

import (
	"encoding/json"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/woohahahaaa/wogo/center/internal/protocol"
	"github.com/woohahahaaa/wogo/center/internal/wsserver"
)

func TestSendRemindReturnsErrorOnCorrelatedEyeError(t *testing.T) {
	// 配对关闭：路由直接走会话归属 agent 的任一活眼（app 的 logf 也是静默的）。
	ws := wsserver.New(wsserver.Config{PairingEnabled: func(string) bool { return false }})
	httpServer := httptest.NewServer(ws.Handler())
	defer httpServer.Close()

	eye, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(httpServer.URL, "http")+"/eye", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer eye.Close()
	regPayload, err := json.Marshal(protocol.RegisterDetail{EyeID: "eye-a", EyeInstanceID: "instance-a", EyeProcessId: 321})
	if err != nil {
		t.Fatal(err)
	}
	if err := eye.WriteJSON(protocol.EventEnvelope{
		Time: time.Now().UnixMilli(), Host: "host-a", AgentType: "opencode",
		Event: protocol.Event{Type: protocol.EventRegister, Detail: regPayload},
	}); err != nil {
		t.Fatal(err)
	}
	var welcome protocol.Envelope
	if err := eye.ReadJSON(&welcome); err != nil || welcome.Type != protocol.FrameWelcome {
		t.Fatalf("welcome: env=%v err=%v", welcome, err)
	}
	ws.SetSessionAgent("S1", "opencode")

	sender := &wsSender{ws: ws, logf: func(string, ...interface{}) {}}
	result := make(chan error, 1)
	go func() {
		result <- sender.SendRemind(t.Context(), "S1", "请汇报当前进度", 0)
	}()

	// 逐帧等提醒命令帧拿 requestID（心跳等噪声帧顺带跳过）。
	_ = eye.SetReadDeadline(time.Now().Add(5 * time.Second))
	var remind protocol.Envelope
	for {
		var env protocol.Envelope
		if err := eye.ReadJSON(&env); err != nil {
			t.Fatalf("read remind frame: %v", err)
		}
		if env.Type == protocol.FrameSendMessage {
			remind = env
			break
		}
	}
	if remind.ID == "" {
		t.Fatalf("提醒命令帧缺少 requestID: %+v", remind)
	}

	// EYE 明确拒绝 → correlated error 必须回传给调用方。
	replied, err := json.Marshal(map[string]string{"reason": "oc.prompt_async_failed", "message": "rejected", "requestID": remind.ID})
	if err != nil {
		t.Fatal(err)
	}
	if err := eye.WriteJSON(protocol.EventEnvelope{
		Time: time.Now().UnixMilli(), Host: "host-a", AgentType: "opencode",
		Event: protocol.Event{Type: protocol.EventError, Detail: replied},
	}); err != nil {
		t.Fatal(err)
	}

	select {
	case err := <-result:
		if err == nil {
			t.Fatal("SendRemind 收到 EYE 拒答应返回 error（fire-and-forget 已废除）")
		}
		if !strings.Contains(err.Error(), "oc.prompt_async_failed") {
			t.Fatalf("err = %v; want correlated eye failure", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("SendRemind 未等到回执")
	}
}
