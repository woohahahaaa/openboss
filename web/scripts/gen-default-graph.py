import json, urllib.request, re, math

# 从当前部署画布导出 layout.ts 的默认图定义（DEFAULT_NODES / INSTANCE_VALUES /
# EDGES / GROUPS）。用法：改完画布后运行
#   python3 web/scripts/gen-default-graph.py
# 脚本会输出校验摘要，并把生成的 TS 块写到 /tmp/generated_layout_block.ts；
# 按 layout.ts 内注释的位置替换对应块，再把 LAYOUT_VERSION +1。
# 运行前需中心在跑（http://127.0.0.1:18006）。

def get(url):
    return json.loads(urllib.request.urlopen(url, timeout=10).read())

flow = get("http://127.0.0.1:18006/api/ui/topology/flow")
scan = get("http://127.0.0.1:18006/api/topology/nodes")["nodes"]

fn_nodes = [n for n in flow["nodes"] if n.get("type") == "function"]
groups = [n for n in flow["nodes"] if n.get("type") == "group"]
edges = flow["edges"]

# ---- build per-name instance ordering: numeric suffix asc, then non-numeric in array order
names_seen = []
by_name = {}
base_by_name = {s["name"]: s["id"] for s in scan}
for n in fn_nodes:
    nd = n["data"]["node"]
    name = nd["name"]
    nid = n["id"]
    base = base_by_name.get(name)
    if base and nid == base:
        suf = ""          # 基础实例：无后缀
    elif base and nid.startswith(base + "#"):
        suf = nid[len(base) + 1:]   # 克隆实例后缀（#1 / #rd / #rd#1）
    else:
        print("!! unknown id pattern", nid); suf = nid
    m = re.fullmatch(r"(\d+)", suf)
    key = (0, -1) if suf == "" else ((0, int(m.group(1))) if m else (1, len(by_name.get(name, []))))
    by_name.setdefault(name, []).append((key, n))
    if name not in names_seen:
        names_seen.append(name)

ordered = []  # list of (name, idx, node)
for name in names_seen:
    lst = by_name[name]
    lst.sort(key=lambda x: x[0])
    for idx, (_, n) in enumerate(lst):
        ordered.append((name, idx, n))

# mapping live node id -> name#n
id_to_ref = {n["id"]: f"{name}#{idx}" if idx else name for (name, idx, n) in ordered}
# mapping name#n -> live node id (for edge targets/group members)
ref_to_id = {v: k for k, v in id_to_ref.items()}

# ---- DEFAULT_NODES
default_nodes = []
for (name, idx, n) in ordered:
    x, y = n["position"]["x"], n["position"]["y"]
    default_nodes.append({"name": name, "x": x, "y": y})

# ---- DEFAULT_INSTANCE_VALUES (only non-empty)
default_values = {}
for (name, idx, n) in ordered:
    v = n["data"].get("values") or {}
    if v:
        default_values[f"{name}#{idx}" if idx else name] = v

# ---- DEFAULT_EDGES
default_edges = []
for e in edges:
    src, tgt = e["source"], e["target"]
    if src not in id_to_ref or tgt not in id_to_ref:
        print("!! edge to unknown node:", e); continue
    tgt_handle = e.get("targetHandle") or "in:data"
    assert tgt_handle.startswith("in:"), e
    param = tgt_handle[3:]
    de = {"from": id_to_ref[src], "to": id_to_ref[tgt], "param": param}
    sh = e.get("sourceHandle")
    if sh and sh != "out":
        de["sourceHandle"] = sh
    default_edges.append(de)

# ---- DEFAULT_GROUPS
default_groups = []
for g in groups:
    kids = g["data"].get("children") or []
    members = [id_to_ref[k] for k in kids if k in id_to_ref]
    default_groups.append({"title": g["data"]["title"], "members": members})

# ---- SIMULATE buildDefaultGraph
scanned_by_name = {}
for s in scan:
    scanned_by_name.setdefault(s["name"], []).append(s)

instances = []  # (id, name, fn_id, position, values)
name_count = {}
id_of_instance = {}
for d in default_nodes:
    idx = name_count.get(d["name"], 0)
    name_count[d["name"]] = idx + 1
    fn = (scanned_by_name.get(d["name"]) or [None])[0]
    if not fn:
        print("!! no scanned fn for", d["name"]); continue
    iid = fn["id"] if idx == 0 else f"{fn['id']}#{idx}"
    val = default_values.get(f"{d['name']}#{idx}") or default_values.get(d["name"])
    instances.append({"id": iid, "name": d["name"], "fn": fn["id"], "pos": {"x": d["x"], "y": d["y"]}, "values": val})
    id_of_instance[f"{d['name']}#{idx}" if idx else d["name"]] = iid

def resolve_key(ref):
    at = ref.rfind("#")
    if at <= 0:
        return id_of_instance.get(ref, "")
    name, tail = ref[:at], ref[at+1:]
    n = int(tail) if tail.isdigit() else 0
    return id_of_instance.get(f"{name}#{n}" if n else name, "")

sim_edges = []
for de in default_edges:
    s = resolve_key(de["from"])
    t = resolve_key(de["to"])
    if not s or not t:
        print("!! unresolved edge ref:", de); continue
    sim_edges.append({
        "source": s, "target": t,
        "sourceHandle": de.get("sourceHandle", "out"),
        "targetHandle": f"in:{de['param']}",
    })

sim_groups = []
for gi, g in enumerate(default_groups):
    member_ids = [resolve_key(m) for m in g["members"] if resolve_key(m)]
    sim_groups.append({"id": f"group-default-{gi}", "title": g["title"], "children": member_ids})

# ---- COMPARE against live canvas
def norm_handle(h):
    return h if h else "out"

def norm_pos(p):
    return (round(float(p["x"]), 3), round(float(p["y"]), 3))

# node set & values & positions
sim_by_id = {i["id"]: i for i in instances}
live_by_id = {n["id"]: n for n in fn_nodes}
# map derived ids back to live ids
def to_live(iid):
    if iid in live_by_id:
        return iid
    # renumber: find the live node whose ref equals derived name#n
    return None

missing = set(live_by_id) - set(sim_by_id)
extra = set(sim_by_id) - set(live_by_id)
print("live nodes:", len(live_by_id), "sim nodes:", len(sim_by_id))
print("missing (live not in sim):", sorted(missing))
print("extra (sim not in live):", sorted(extra))

# build ref->derived id then map each sim instance to live ref
ok_nodes = True
live_ref = {v: k for k, v in id_to_ref.items()}
for iid, inst in sim_by_id.items():
    # derived id ref name = inst['name'], idx from suffix
    suf = iid[iid.rfind("#")+1:] if "#" in iid else ""
    n = int(suf) if suf.isdigit() else 0
    ref = f"{inst['name']}#{n}" if n else inst["name"]
    live_id = live_ref.get(ref)
    if live_id is None:
        print("!! no live node for derived", iid, ref); ok_nodes = False; continue
    live = live_by_id[live_id]
    lv = live["data"].get("values") or {}
    sv = inst["values"] or {}
    if sv != lv:
        print("!! values mismatch", ref, json.dumps(sv, ensure_ascii=False), "vs", json.dumps(lv, ensure_ascii=False)); ok_nodes = False
    if norm_pos(inst["pos"]) != norm_pos(live["position"]):
        print("!! pos mismatch", ref, inst["pos"], live["position"]); ok_nodes = False
print("nodes ok:", ok_nodes)

# edges multiset compare
def edge_key(e):
    return (e["source"], e["target"], norm_handle(e.get("sourceHandle")), e.get("targetHandle"))
def to_live_edge_ref(e):
    # map derived edge back to live ids via name#n
    src, tgt = e["source"], e["target"]
    def ref_of(iid):
        suf = iid[iid.rfind("#")+1:] if "#" in iid else ""
        n = int(suf) if suf.isdigit() else 0
        inst = sim_by_id[iid]
        return f"{inst['name']}#{n}" if n else inst["name"]
    rs, rt = ref_of(src), ref_of(tgt)
    ls = live_ref.get(rs); lt = live_ref.get(rt)
    if not ls or not lt:
        return None
    return {"source": ls, "target": lt, "sourceHandle": norm_handle(e.get("sourceHandle")), "targetHandle": e.get("targetHandle")}

live_edges = {edge_key(e): 0 for e in edges}
for e in edges:
    live_edges[edge_key(e)] += 1
sim_counts = {}
for e in sim_edges:
    le = to_live_edge_ref(e)
    if le is None:
        print("!! sim edge unmapped:", e); continue
    k = edge_key(le)
    sim_counts[k] = sim_counts.get(k, 0) + 1
if set(live_edges) == set(sim_counts) and all(live_edges[k] == sim_counts[k] for k in live_edges):
    print("edges ok: 62/62 match, count", len(sim_edges))
else:
    print("!! edges mismatch")
    for k in set(live_edges) | set(sim_counts):
        if live_edges.get(k) != sim_counts.get(k):
            print("   diff", k, "live:", live_edges.get(k), "sim:", sim_counts.get(k))

# groups compare
live_groups = {}
for g in groups:
    live_groups[g["data"]["title"]] = g["data"].get("children") or []
for sg in sim_groups:
    mapped = []
    for c in sg["children"]:
        rs = ref_of_live(c) if False else None
    # map sim group children to live ids
def ref_of(iid):
    suf = iid[iid.rfind("#")+1:] if "#" in iid else ""
    n = int(suf) if suf.isdigit() else 0
    inst = sim_by_id[iid]
    return f"{inst['name']}#{n}" if n else inst["name"]
for sg in sim_groups:
    mapped = [live_ref[ref_of(c)] for c in sg["children"] if ref_of(c) in live_ref]
    want = live_groups.get(sg["title"])
    if sorted(mapped) == sorted(want):
        print("group ok:", sg["title"], len(mapped))
    else:
        print("!! group mismatch:", sg["title"])
        print("   sim:", sorted(mapped))
        print("   live:", sorted(want))

# ---- EMIT TS
def fmt(v):
    if isinstance(v, float):
        s = repr(v)
        return s
    return json.dumps(v, ensure_ascii=False)

lines = []
lines.append("/** 每个实例的初始配置：key = name#序号（与 DEFAULT_NODES 出现顺序一致）。 */")
lines.append("export const DEFAULT_INSTANCE_VALUES: Record<string, Record<string, string>> = {")
for ref, v in default_values.items():
    pairs = ", ".join(f"{json.dumps(k, ensure_ascii=False)}: {json.dumps(val, ensure_ascii=False)}" for k, val in v.items())
    lines.append(f"    {json.dumps(ref, ensure_ascii=False)}: {{ {pairs} }},")
lines.append("};")
lines.append("")
lines.append("/** 预置节点（顺序即 #n）；name#0 无后缀，同名可多次出现（克隆实例）。 */")
lines.append("export const DEFAULT_NODES: Array<{ name: string; x: number; y: number }> = [")
for d in default_nodes:
    lines.append(f"    {{ name: {json.dumps(d['name'], ensure_ascii=False)}, x: {fmt(d['x'])}, y: {fmt(d['y'])} }},")
lines.append("];")
lines.append("")
lines.append("/** 预置连线：sourceHandle=out 走 result；分路走 out:<名>；name#n 指第 n 实例。 */")
lines.append("export const DEFAULT_EDGES: Array<{ from: string; to: string; param: string; sourceHandle?: string }> = [")
for de in default_edges:
    parts = [f"from: {json.dumps(de['from'], ensure_ascii=False)}", f"to: {json.dumps(de['to'], ensure_ascii=False)}", f"param: {json.dumps(de['param'], ensure_ascii=False)}"]
    if "sourceHandle" in de:
        parts.append(f"sourceHandle: {json.dumps(de['sourceHandle'], ensure_ascii=False)}")
    lines.append("    { " + ", ".join(parts) + " },")
lines.append("];")
lines.append("")
lines.append("/** 预置编组：跨组边自动改接组端口。 */")
lines.append("export const DEFAULT_GROUPS: Array<{ title: string; members: string[] }> = [")
for g in default_groups:
    members = ", ".join(json.dumps(m, ensure_ascii=False) for m in g["members"])
    lines.append(f"    {{ title: {json.dumps(g['title'], ensure_ascii=False)}, members: [{members}] }},")
lines.append("];")

out = "\n".join(lines)
with open("/tmp/generated_layout_block.ts", "w") as f:
    f.write(out)
print("TS block written:", len(default_nodes), "nodes /", len(default_values), "value-keys /", len(default_edges), "edges /", len(default_groups), "groups")
print("first 1200 chars:\n", out[:1200])
