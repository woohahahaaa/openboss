package app

import (
	"testing"

	"github.com/woohahahaaa/wogo/center/internal/nodelogic"
	"github.com/woohahahaaa/wogo/center/internal/sheet"
	"github.com/woohahahaaa/wogo/center/internal/topologystore"
)

// gateway 直通：store 有合法画布 → run 返回 handled=true 且真实写表。
func TestNodeEngineGatewayRunsCanvas(t *testing.T) {
	dir := t.TempDir()
	store, err := topologystore.LoadFrom(dir + "/topology.json")
	if err != nil {
		t.Fatal(err)
	}
	flow := `{"layoutV":24,"nodes":[
		{"id":"eye","type":"function","data":{"node":{"id":"x","name":"EYE活动"},"values":{}}},
		{"id":"split","type":"function","data":{"node":{"id":"x","name":"条件判断"},"values":{"规则": "[{\"name\": \"用户输入文字\", \"field\": \"eventType\", \"op\": \"=\", \"value\": \"user_text_input\"}]"}}},
		{"id":"read","type":"function","data":{"node":{"id":"x","name":"会话活动表"},"values":{}}},
		{"id":"split1","type":"function","data":{"node":{"id":"x","name":"条件判断"},"values":{"规则": "[{\"name\": \"恢复运行\", \"field\": \"State\", \"op\": \"=\", \"value\": \"running;stopped;remind_failed;sick;error;deleted;archived\"}, {\"name\": \"子运行\", \"field\": \"State\", \"op\": \"=\", \"value\": \"subsession_running\"}]"}}},
		{"id":"write","type":"function","data":{"node":{"id":"x","name":"会话活动表"},"values":{
			"写入字段":"State;StoppedAt;SickAt;LastValidAt;LastActivityAgo;ReminderedCount;LastQueryStatus",
			"新值":"running;0;0;now;0;0;ok"}}}],
		"edges":[
		{"id":"e1","source":"eye","target":"split","sourceHandle":"out","targetHandle":"in:数据"},
		{"id":"e2","source":"split","target":"read","sourceHandle":"out:用户输入文字","targetHandle":"in:数据"},
		{"id":"e3","source":"read","target":"split1","sourceHandle":"out","targetHandle":"in:数据"},
		{"id":"e4","source":"split1","target":"write","sourceHandle":"out:恢复运行","targetHandle":"in:数据"}]}`
	store.SetFlow([]byte(flow))

	sh := sheet.New(5, nil)
	sh.SetNowFn(func() int64 { return 1000 })
	nodelogic.SetRuntime(&nodelogic.Runtime{Sheet: sh})
	defer nodelogic.SetRuntime(nil)
	sh.EnsureFor("opencode", "SG", nil, 1000)
	sh.Stop("SG", 1000)

	gw := newNodeEngineGateway(store)
	handled, err := gw.run(map[string]any{"sessionID": "SG", "eventType": "user_text_input"})
	if err != nil {
		t.Fatal(err)
	}
	if !handled {
		t.Fatal("画布应接管事件")
	}
	n, _ := sh.Find("SG")
	if n.State != sheet.StateRunning || n.StoppedAt != 0 {
		t.Fatalf("State=%s StoppedAt=%d 期望 running/0", n.State, n.StoppedAt)
	}

	// 画布清空后：不再接管（handled=false → 调用方回退硬编码）。
	store.SetFlow(nil)
	handled2, err2 := gw.run(map[string]any{"sessionID": "SG", "eventType": "user_text_input"})
	if err2 != nil {
		t.Fatal(err2)
	}
	if handled2 {
		t.Fatal("空画布不应接管")
	}
}

// 画布热更新：Generation 变化后 gateway 重建引擎并按新图执行。
func TestNodeEngineGatewayHotReload(t *testing.T) {
	dir := t.TempDir()
	store, _ := topologystore.LoadFrom(dir + "/topology.json")
	mkFlow := func(routeValue string) []byte {
		return []byte(`{"layoutV":24,"nodes":[
		{"id":"eye","type":"function","data":{"node":{"id":"x","name":"EYE活动"},"values":{}}},
		{"id":"split","type":"function","data":{"node":{"id":"x","name":"条件判断"},"values":{"规则": "[{\"name\": \"` + routeValue + `\", \"field\": \"eventType\", \"op\": \"=\", \"value\": \"user_text_input\"}]"}}},
		{"id":"noop","type":"function","data":{"node":{"id":"x","name":"EYE活动"},"values":{}}}],
		"edges":[
		{"id":"e1","source":"eye","target":"split","sourceHandle":"out","targetHandle":"in:数据"},
		{"id":"e2","source":"split","target":"noop","sourceHandle":"out:` + routeValue + `","targetHandle":"in:数据"}]}`)
	}
	store.SetFlow(mkFlow("用户输入文字"))

	sh := sheet.New(5, nil)
	nodelogic.SetRuntime(&nodelogic.Runtime{Sheet: sh})
	defer nodelogic.SetRuntime(nil)

	gw := newNodeEngineGateway(store)
	if ok, _ := gw.run(map[string]any{"eventType": "user_text_input"}); !ok {
		t.Fatal("首版画布应接管")
	}
	// 热更新：改路由名后旧事件不再命中（handled 仍 true，但走不到 noop）。
	store.SetFlow(mkFlow("别的路"))
	if ok, _ := gw.run(map[string]any{"eventType": "user_text_input"}); !ok {
		t.Fatal("新画布仍应接管")
	}
}
