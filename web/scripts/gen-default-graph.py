import json, urllib.request, re, sys

# 从当前部署画布导出 layout.ts 的默认图定义（DEFAULT_NODES / INSTANCE_VALUES /
# EDGES / GROUPS / CONTAINERS）。用法：
#   python3 web/scripts/gen-default-graph.py            # 干跑：校验 + 写 /tmp/generated_layout_block.ts
#   python3 web/scripts/gen-default-graph.py --write    # 同时替换 layout.ts 各块并 +1 LAYOUT_VERSION
# 运行前需中心在跑（http://127.0.0.1:18006）。
#
# 画布 → 默认图的表达力约定：
#   · 编组端口节点（group-input/output）不导出：buildDefaultGraph 会按
#     「未被组内边喂养的输入参数 / 流出组外的成员」重新推导并物化端口。
#     gin:/gout: 外部边在导出时解析回「外部 ↔ 组内成员」的直达边。
#   · 端口节点若没有任何入边（手动加的死端口），其出边一并丢弃（引擎与
#     默认图语义里都是死线）。
#   · Foreach 容器导出为 CONTAINERS 块（key = 容器#N，按 live id 数字序），
#     可作为组成员出现在 GROUPS 里（parentGroup = group-default-N）。

BASE = "http://127.0.0.1:18006"
LAYOUT_TS = "src/components/node/layout.ts"

def get(url):
    return json.loads(urllib.request.urlopen(url, timeout=10).read())

flow = get(f"{BASE}/api/ui/topology/flow")
scan = get(f"{BASE}/api/topology/nodes")["nodes"]

fn_nodes = [n for n in flow["nodes"] if n.get("type") == "function"]
groups = [n for n in flow["nodes"] if n.get("type") == "group"]
conts = [n for n in flow["nodes"] if n.get("type") == "foreach"]
ports = [n for n in flow["nodes"] if n.get("type") in ("group-input", "group-output")]
edges = flow["edges"]

# ---- 函数实例引用：name#idx（基础实例在前，数字后缀升序，其余按出现序）
# 对齐用「扫描 id」（live 存档里 data.node.name 可能是改名前的旧名，如 QueryEye），
# 显示名一律取扫描的最新名字。
scan_by_id = {s["id"]: s for s in scan}
def scan_base(nid):
    hits = [s for s in scan_by_id if nid == s or nid.startswith(s + "#")]
    return max(hits, key=len) if hits else None
names_seen = []
by_name = {}
for n in fn_nodes:
    base = scan_base(n["id"])
    if base is None:
        print("!! no scanned fn for", n["id"]); continue
    name = scan_by_id[base]["name"]
    nid = n["id"]
    suf = "" if nid == base else nid[len(base) + 1:]
    m = re.fullmatch(r"(\d+)", suf)
    key = (0, -1) if suf == "" else ((0, int(m.group(1))) if m else (1, len(by_name.get(name, []))))
    by_name.setdefault(name, []).append((key, n))
    if name not in names_seen:
        names_seen.append(name)

ordered = []
for name in names_seen:
    lst = by_name[name]
    lst.sort(key=lambda x: x[0])
    for idx, (_, n) in enumerate(lst):
        ordered.append((name, idx, n))
id_to_ref = {n["id"]: f"{name}#{idx}" if idx else name for (name, idx, n) in ordered}

# ---- 容器引用：容器#N（live id 数字序稳定）
def cont_num(c):
    m = re.search(r"(\d+)$", c["id"])
    return int(m.group(1)) if m else 0
conts = sorted(conts, key=cont_num)
cont_key = {c["id"]: f"容器#{i}" for i, c in enumerate(conts)}

def ref_of(nid):
    if nid in id_to_ref: return id_to_ref[nid]
    if nid in cont_key: return cont_key[nid]
    return None

# ---- 组顺序：live id 形如 group-default-N（铺默认图而来）；否则按出现序
def group_num(g):
    m = re.search(r"(\d+)$", g["id"])
    return int(m.group(1)) if m else 0
has_num_ids = all(re.search(r"(\d+)$", g["id"]) for g in groups)
groups = sorted(groups, key=group_num) if has_num_ids else groups
gid_index = {g["id"]: i for i, g in enumerate(groups)}

# ---- 端口解析：gin:/gout: 外部边 → 直达成员边；无入边的死端口出边丢弃
port_ids = {p["id"] for p in ports}
internal_from_port = {}   # portId -> [(member, in:param)]
internal_to_port = {}     # portId -> [(member, sourceHandle)]
for e in edges:
    if e["source"] in port_ids:
        th = e.get("targetHandle") or ""
        internal_from_port.setdefault(e["source"], []).append((e["target"], th[3:] if th.startswith("in:") else "data"))
    if e["target"] in port_ids:
        internal_to_port.setdefault(e["target"], []).append((e["source"], e.get("sourceHandle") or "out"))
live_port_in = {e["target"] for e in edges if e["target"] in port_ids}

norm_edges = []
def add_edge(src, sh, tgt, param):
    if src is None or tgt is None or ref_of(src) is None or ref_of(tgt) is None:
        return
    norm_edges.append({"source": src, "sourceHandle": sh, "target": tgt, "targetHandle": f"in:{param}"})

for e in edges:
    s, t = e["source"], e["target"]
    sh = e.get("sourceHandle") or "out"
    th = e.get("targetHandle") or "in:data"
    param = th[3:] if th.startswith("in:") else "data"
    # 端口相关：死端口（无入边）的出边丢弃；组卡片的 gin/gout 边解析成直达边
    if s in port_ids:
        continue
    if t in port_ids:
        continue
    if s in gid_index and str(sh).startswith("gout:"):
        port_id = sh[5:]
        for member, msh in internal_to_port.get(port_id, []):
            add_edge(member, msh, t, param)
        continue
    if t in gid_index and str(th).startswith("gin:"):
        port_id = th[4:]
        for member, mparam in internal_from_port.get(port_id, []):
            add_edge(s, sh, member, mparam)
        continue
    add_edge(s, sh, t, param)

# ---- DEFAULT_NODES / DEFAULT_INSTANCE_VALUES
default_nodes = [{"name": name, "x": n["position"]["x"], "y": n["position"]["y"]} for (name, idx, n) in ordered]
default_values = {}
for (name, idx, n) in ordered:
    v = n["data"].get("values") or {}
    if v:
        default_values[f"{name}#{idx}" if idx else name] = v

# ---- DEFAULT_EDGES（引用形式；sourceHandle=out 省略）
default_edges = []
for e in norm_edges:
    de = {"from": ref_of(e["source"]), "to": ref_of(e["target"]), "param": e["targetHandle"][3:]}
    if e["sourceHandle"] and e["sourceHandle"] != "out":
        de["sourceHandle"] = e["sourceHandle"]
    default_edges.append(de)

# ---- DEFAULT_CONTAINERS（parentGroup = group-default-N）
group_children = {g["id"]: g["data"].get("children") or [] for g in groups}
default_containers = []
for c in conts:
    parent = c["data"].get("parent")
    gi = gid_index.get(parent)
    members = [id_to_ref[m] for m in (c["data"].get("children") or []) if m in id_to_ref]
    default_containers.append({
        "key": cont_key[c["id"]],
        "title": c["data"].get("title") or "",
        "arrayField": c["data"].get("arrayField") or "",
        "parentGroup": f"group-default-{gi}" if gi is not None else "",
        "members": members,
        "x": c["position"]["x"], "y": c["position"]["y"],
    })

# ---- DEFAULT_GROUPS
default_groups = []
for g in groups:
    members = [ref_of(m) for m in group_children[g["id"]] if ref_of(m)]
    default_groups.append({"title": g["data"].get("title") or "", "members": members})

# ---- 模拟 buildDefaultGraph 并与 live（归一化后）比对
scanned_by_name = {}
for s in scan:
    scanned_by_name.setdefault(s["name"], []).append(s)
name_count = {}
id_of_instance = {}
for d in default_nodes:
    idx = name_count.get(d["name"], 0)
    name_count[d["name"]] = idx + 1
    fn = (scanned_by_name.get(d["name"]) or [None])[0]
    if not fn:
        print("!! no scanned fn for", d["name"]); continue
    iid = fn["id"] if idx == 0 else f"{fn['id']}#{idx}"
    id_of_instance[f"{d['name']}#{idx}" if idx else d["name"]] = iid

def resolve_key(ref):
    at = ref.rfind("#")
    if at <= 0: return id_of_instance.get(ref, "")
    name, tail = ref[:at], ref[at+1:]
    n = int(tail) if tail.isdigit() else 0
    return id_of_instance.get(f"{name}#{n}" if n else name, "")
container_id_of = {c["key"]: f"foreach-{i+1}" for i, c in enumerate(default_containers)}
def resolve_ref(ref): return resolve_key(ref) or container_id_of.get(ref, "")

sim_edges = [{"source": resolve_ref(de["from"]), "target": resolve_ref(de["to"]),
              "sourceHandle": de.get("sourceHandle", "out"),
              "targetHandle": f"in:{de['param']}"} for de in default_edges]

def norm_pos(p):
    if isinstance(p, dict):
        return (round(float(p["x"]), 2), round(float(p["y"]), 2))
    return (round(float(p[0]), 2), round(float(p[1]), 2))
ok = True
sim_by_id = {}
for d in default_nodes:
    idx = name_count and None  # placeholder, recomputed below
# 重新计算实例（与上面一致，便于按 ref 比对）
name_count = {}
sim_inst = {}
for d in default_nodes:
    idx = name_count.get(d["name"], 0)
    name_count[d["name"]] = idx + 1
    ref = f"{d['name']}#{idx}" if idx else d["name"]
    sim_inst[ref] = {"pos": (d["x"], d["y"]), "values": default_values.get(ref) or {}}
live_by_ref = {id_to_ref[n["id"]]: {"pos": (n["position"]["x"], n["position"]["y"]), "values": n["data"].get("values") or {}} for n in fn_nodes}
if set(sim_inst) != set(live_by_ref):
    ok = False
    print("!! node set differs: only-sim", sorted(set(sim_inst) - set(live_by_ref)), "only-live", sorted(set(live_by_ref) - set(sim_inst)))
for ref in set(sim_inst) & set(live_by_ref):
    if norm_pos(sim_inst[ref]["pos"]) != norm_pos(live_by_ref[ref]["pos"]):
        ok = False; print("!! pos mismatch", ref, sim_inst[ref]["pos"], live_by_ref[ref]["pos"])
    if sim_inst[ref]["values"] != live_by_ref[ref]["values"]:
        ok = False; print("!! values mismatch", ref, json.dumps(sim_inst[ref]["values"], ensure_ascii=False), "vs", json.dumps(live_by_ref[ref]["values"], ensure_ascii=False))
def edge_key(e): return (e["source"], e["target"], e["sourceHandle"], e["targetHandle"])
from collections import Counter
live_ek = Counter(edge_key(e) for e in norm_edges)
sim_ek = Counter()
for e in sim_edges:
    # 模拟实例 id → 引用，才能与 live 归一化边对齐
    sr = next((r for r, i in id_of_instance.items() if i == e["source"]), None) or next((k for k, v in container_id_of.items() if v == e["source"]), None)
    tr = next((r for r, i in id_of_instance.items() if i == e["target"]), None) or next((k for k, v in container_id_of.items() if v == e["target"]), None)
    if sr is None or tr is None:
        ok = False; print("!! sim edge unmapped", e); continue
    sim_ek[(sr, tr, e["sourceHandle"], e["targetHandle"])] += 1
live_ref_edges = Counter((ref_of(e["source"]), ref_of(e["target"]), e["sourceHandle"], e["targetHandle"]) for e in norm_edges)
if sim_ek != live_ref_edges:
    ok = False
    print("!! edges differ:")
    for k in set(sim_ek) | set(live_ref_edges):
        if sim_ek.get(k) != live_ref_edges.get(k):
            print("   ", k, "sim:", sim_ek.get(k), "live:", live_ref_edges.get(k))
else:
    print("edges ok:", len(sim_edges), "条一致")
for g, dg in zip(groups, default_groups):
    live_m = [ref_of(m) for m in group_children[g["id"]] if ref_of(m)]
    if live_m != dg["members"]:
        ok = False; print("!! group mismatch", dg["title"], "sim:", dg["members"], "live:", live_m)
if ok:
    print("groups ok:", len(default_groups))
for c, dc in zip(conts, default_containers):
    live_m = [id_to_ref[m] for m in (c["data"].get("children") or []) if m in id_to_ref]
    if live_m != dc["members"]:
        ok = False; print("!! container mismatch", dc["key"])
print(f"live: {len(fn_nodes)} fn / {len(norm_edges)} edges / {len(groups)} groups / {len(conts)} containers；导出 blocks：nodes={len(default_nodes)} edges={len(default_edges)}")
print("compare:", "OK ✓" if ok else "有差异，见上方 !!")

# ---- EMIT TS
def fmt(v):
    return json.dumps(v, ensure_ascii=False)

lines = []
lines.append("/** 每个实例的初始配置：key = name#序号（与 DEFAULT_NODES 出现顺序一致）。 */")
lines.append("export const DEFAULT_INSTANCE_VALUES: Record<string, Record<string, string>> = {")
for ref in default_values:
    v = default_values[ref]
    pairs = ", ".join(f"{fmt(k)}: {fmt(val)}" for k, val in v.items())
    lines.append(f"    {fmt(ref)}: {{ {pairs} }},")
lines.append("};")
lines.append("")
lines.append("/** 预置节点（顺序即 #n）；name#0 无后缀，同名可多次出现（克隆实例）。 */")
lines.append("export const DEFAULT_NODES: Array<{ name: string; x: number; y: number }> = [")
for d in default_nodes:
    lines.append(f"    {{ name: {fmt(d['name'])}, x: {fmt(d['x'])}, y: {fmt(d['y'])} }},")
lines.append("];")
lines.append("")
lines.append("/** 预置可执行容器（foreach）：像编组一样的盒子，成员在内部逐条执行。 */")
lines.append("export const DEFAULT_CONTAINERS: Array<{")
lines.append("    key: string;")
lines.append("    title: string;")
lines.append("    arrayField: string;")
lines.append("    parentGroup: string;")
lines.append("    members: string[];")
lines.append("    x: number;")
lines.append("    y: number;")
lines.append("}> = [")
for c in default_containers:
    m = ", ".join(fmt(x) for x in c["members"])
    lines.append("    {")
    lines.append(f"        key: {fmt(c['key'])},")
    lines.append(f"        title: {fmt(c['title'])},")
    lines.append(f"        arrayField: {fmt(c['arrayField'])},")
    lines.append(f"        parentGroup: {fmt(c['parentGroup'])},")
    lines.append(f"        members: [{m}],")
    lines.append(f"        x: {fmt(c['x'])}, y: {fmt(c['y'])},")
    lines.append("    },")
lines.append("];")
lines.append("")
lines.append("/** 预置连线：sourceHandle=out 走 result；分路走 out:<名>；name#n 指第 n 实例，容器用 容器#N。 */")
lines.append("export const DEFAULT_EDGES: Array<{ from: string; to: string; param: string; sourceHandle?: string }> = [")
for de in default_edges:
    parts = [f"from: {fmt(de['from'])}", f"to: {fmt(de['to'])}", f"param: {fmt(de['param'])}"]
    if "sourceHandle" in de:
        parts.append(f"sourceHandle: {fmt(de['sourceHandle'])}")
    lines.append(f"    {{ {', '.join(parts)} }},")
lines.append("];")
lines.append("")
lines.append("/** 预置编组：members 里可用 容器#N 引用容器。 */")
lines.append("export const DEFAULT_GROUPS: Array<{ title: string; members: string[] }> = [")
for g in default_groups:
    m = ", ".join(fmt(x) for x in g["members"])
    lines.append(f"    {{ title: {fmt(g['title'])}, members: [{m}] }},")
lines.append("];")

block = "\n".join(lines)
with open("/tmp/generated_layout_block.ts", "w", encoding="utf-8") as f:
    f.write(block + "\n")
print("blocks → /tmp/generated_layout_block.ts")

if "--write" in sys.argv and ok:
    src = open(LAYOUT_TS, encoding="utf-8").read()
    def replace_block(src, anchor, end, body):
        i = src.index(anchor)
        j = src.index(end, i) + len(end)
        return src[:i] + body + src[j:]
    src = replace_block(src, "export const DEFAULT_INSTANCE_VALUES", "\n};", "\n".join(lines[:lines.index("};") + 1]))
    # 逐块替换（按生成块之间的边界切）
    n_start = lines.index("/** 预置节点（顺序即 #n）；name#0 无后缀，同名可多次出现（克隆实例）。 */")
    c_start = lines.index("/** 预置可执行容器（foreach）：像编组一样的盒子，成员在内部逐条执行。 */")
    e_start = lines.index("/** 预置连线：sourceHandle=out 走 result；分路走 out:<名>；name#n 指第 n 实例，容器用 容器#N。 */")
    g_start = lines.index("/** 预置编组：members 里可用 容器#N 引用容器。 */")
    src = replace_block(src, "export const DEFAULT_NODES", "];", "\n".join(lines[n_start:lines.index("];", n_start) + 1]))
    _body = "\n".join(lines[c_start:lines.index("];", c_start) + 1])
    _i = src.index("export const DEFAULT_CONTAINERS")
    _j = src.index("}> = [", _i)
    _j = src.index("];", _j) + 2
    src = src[: _i] + _body + src[_j:]
    src = replace_block(src, "export const DEFAULT_EDGES", "];", "\n".join(lines[e_start:lines.index("];", e_start) + 1]))
    src = replace_block(src, "export const DEFAULT_GROUPS", "];", "\n".join(lines[g_start:]))
    m = re.search(r"export const LAYOUT_VERSION = (\d+);", src)
    src = src[:m.start()] + f"export const LAYOUT_VERSION = {int(m.group(1)) + 1};" + src[m.end():]
    src = re.sub(r"预置节点图 = 当前部署画布的快照（[^）]*）：",
                 f"预置节点图 = 当前部署画布的快照（{len(default_nodes)} 节点/{len(default_edges)} 连线/{len(default_groups)} 编组/{len(default_containers)} 容器，layoutV {int(m.group(1)) + 1}）：",
                 src)
    open(LAYOUT_TS, "w", encoding="utf-8").write(src)
    print(f"已写入 {LAYOUT_TS}，LAYOUT_VERSION {m.group(1)} → {int(m.group(1)) + 1}")
elif "--write" in sys.argv:
    print("比对有差异，未写入（先人工看 !! 行）")
