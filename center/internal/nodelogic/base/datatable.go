// Package base is the hidden foundation of the "data sheet" node family.
//
// System rule: a base component (a file named "_..." or ".", or the base/
// folder itself) is never scanned into the node panel — it exists only as
// code for subcomponents to build on. The visible data-table nodes (e.g.
// 会话活动表) wrap this engine and pass in just their own table name, ID
// and the protected fields.
package base

// SheetOption is the minimal information needed to edit any sheet:
// which table, how to locate the record, what to write, and what must stay
// locked. Subcomponents fill these once; they never reimplement the flow.
type SheetOption struct {
	Sheet      string   // 表名（由子组件固定，如"会话活动表"）
	SheetID    string   // 组件的唯一 ID（如 sheet.session_activity）
	Protects   []string // 不可编辑字段：这些字段被锁定，节点流程改不动
	KeyField   string   // 身份键字段：按哪个字段定位记录（如"会话ID"）
	KeyValue   string   // 身份键的值：定位到哪一条记录
	WriteField string   // 要改写的字段名；为空 = 只读查询
	NewValue   string   // 改写后的新值
	Mode       string   // 只读 / 先写后读（默认"先写后读"）
}

// EditSheet is 编辑数据表：the hidden base engine describing the universal
// "locate → write (optional) → read back" flow. It guarantees the read-after-
// write order: a write is applied before the record is read out, so the flow
// downstream always sees the fresh value.
//
// This stage does not touch the real Session Activity Sheet yet (not migrated):
// the return maps are assembled from the passed options so the interface is
// real while the data plumbing is still to come.
func EditSheet(o SheetOption) map[string]any {
	mode := o.Mode
	if mode == "" {
		mode = "先写后读"
	}
	// Protected fields (primary keys / audit columns) can never be written.
	writeField := o.WriteField
	for _, p := range o.Protects {
		if p == o.WriteField {
			writeField = ""
			break
		}
	}
	record := map[string]any{o.KeyField: o.KeyValue}
	written := false
	if writeField != "" {
		record[writeField] = o.NewValue
		written = true
	}
	return map[string]any{
		"sheet":   o.Sheet,
		"sheetId": o.SheetID,
		"mode":    mode,
		"定位":      o.KeyValue,
		"受保护字段":   o.Protects,
		"写入字段":    writeField,
		"新值":      o.NewValue,
		"已写":      written,
		"记录":      record,
	}
}
