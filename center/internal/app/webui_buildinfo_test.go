//go:build !pwa_dev

// 部署偏斜回归测试：二进制内嵌的 web/dist 必须声明服务端要求的全部画布功能
// 标记。2026-10 的实际事故：center 重编了、web 没重编，服务器发出去的旧前端
// 每次保存都被保存门 422 拒绝——刷新页面/注销 SW 都救不了（旧前端就是服务器
// 自己发的）。这里把「内嵌前端 ≥ 服务端必需标记」钉成测试：嵌入副本落后就
// 构建失败，而不是把用户卡在浏览器里。

package app

import (
	"encoding/json"
	"io/fs"
	"strings"
	"testing"

	"github.com/woohahahaaa/wogo/center/internal/topologystore"
)

func TestEmbeddedWebUIBuildInfoCoversRequiredFeatures(t *testing.T) {
	raw, err := fs.ReadFile(webuiFS, "webui/dist/build-info.json")
	if err != nil {
		t.Fatalf("内嵌 web UI 缺少 build-info.json（%v）——先重编前端（cd web && npm run build）再同步嵌入副本（scripts/project.sh 的 build_boss 会自动做）", err)
	}
	var info struct {
		LayoutV  int      `json:"layoutV"`
		Features []string `json:"features"`
	}
	if err := json.Unmarshal(raw, &info); err != nil {
		t.Fatalf("build-info.json 解析失败: %v", err)
	}
	if info.LayoutV <= 0 {
		t.Fatalf("build-info.json 缺 layoutV: %s", raw)
	}
	have := map[string]bool{}
	for _, f := range info.Features {
		have[f] = true
	}
	var missing []string
	for _, f := range topologystore.RequiredCanvasFeatures() {
		if !have[f] {
			missing = append(missing, f)
		}
	}
	if len(missing) > 0 {
		t.Fatalf("内嵌 web UI 缺少必需画布功能标记 %s —— 重编前端再构建 center，否则保存门会拒绝该前端发出的每一次保存", strings.Join(missing, ", "))
	}
}
