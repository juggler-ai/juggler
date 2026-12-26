package y_crdt

import "fmt"

// cloneYMapIncludingTombstoned copies a YMap's entries using GetMap() so that
// tombstoned field items are included. This is necessary when Copy() is called
// during undo/redo: the field items may have been tombstoned by the deletion
// that is being undone, so ForEach() (used by Clone()) would produce an empty map.
func cloneYMapIncludingTombstoned(src *YMap) *YMap {
	m := NewYMap(nil)
	for key, item := range src.GetMap() {
		content := item.Content.GetContent()
		if len(content) == 0 {
			continue
		}
		value := content[len(content)-1]
		if inner, ok := value.(*YMap); ok {
			m.Set(key, cloneYMapIncludingTombstoned(inner))
		} else if at, ok := value.(IAbstractType); ok {
			m.Set(key, at.Clone())
		} else {
			m.Set(key, value)
		}
	}
	return m
}

var typeRefs = []func(decoder *UpdateDecoderV1) (IAbstractType, error){
	readYArray,
	readYMap,
	readYText,
	readYXmlElement,
	readYXmlFragment,
	readYXmlHook,
	readYXmlText,
}

type ContentType struct {
	Type IAbstractType
}

func (c *ContentType) GetLength() Number {
	return 1
}

func (c *ContentType) GetContent() ArrayAny {
	return ArrayAny{c.Type}
}

func (c *ContentType) IsCountable() bool {
	return true
}

func (c *ContentType) Copy() IAbstractContent {
	ymap, ok := c.Type.(*YMap)
	if !ok {
		return NewContentType(c.Type.Clone().(IAbstractType))
	}
	return NewContentType(cloneYMapIncludingTombstoned(ymap))
}

func (c *ContentType) Splice(offset Number) IAbstractContent {
	return nil
}

func (c *ContentType) MergeWith(right IAbstractContent) bool {
	return false
}

func (c *ContentType) Integrate(trans *Transaction, item *Item) {
	c.Type.Integrate(trans.Doc, item)
}

// Delete deletes everything the type holds along with it, as Yjs's
// ContentType.delete does: every element of its list and the current value of
// every key of its map. Left in place, they stay live under a deleted parent —
// out of reach, never collected, and written into every encoded state.
func (c *ContentType) Delete(trans *Transaction) {
	deleteChild := func(item *Item) {
		if !item.Deleted() {
			item.Delete(trans)
		} else if item.ID.Clock < trans.BeforeState[item.ID.Client] {
			// Already deleted, so it is not in this transaction's delete set,
			// but it will be collected after it; queue it to be merged.
			trans.MergeStructs = append(trans.MergeStructs, item)
		}
	}
	for item := c.Type.StartItem(); item != nil; item = item.Right {
		deleteChild(item)
	}
	for _, item := range c.Type.GetMap() {
		deleteChild(item)
	}
	delete(trans.Changed, c.Type)
}

// GC collects everything the type holds, as Yjs's ContentType.gc does: each
// child is replaced by a GC struct, since its parent is gone. A key's earlier
// values hang off its current one to the left.
func (c *ContentType) GC(store *StructStore) {
	for item := c.Type.StartItem(); item != nil; {
		next := item.Right
		item.GC(store, true)
		item = next
	}
	c.Type.SetStartItem(nil)
	for _, item := range c.Type.GetMap() {
		for item != nil {
			left := item.Left
			item.GC(store, true)
			item = left
		}
	}
	c.Type.SetMap(make(map[string]*Item))
}

func (c *ContentType) Write(encoder *UpdateEncoderV1, offset Number) error {
	c.Type.Write(encoder)
	return nil
}

func (c *ContentType) GetRef() uint8 {
	return RefContentType
}

func NewContentType(t IAbstractType) *ContentType {
	return &ContentType{Type: t}
}

func ReadContentType(decoder *UpdateDecoderV1) (IAbstractContent, error) {
	refID, err := decoder.ReadTypeRef()
	if err != nil {
		return nil, err
	}

	if int(refID) >= len(typeRefs) {
		return nil, fmt.Errorf("index out of range. refID:%d len:%d", refID, len(typeRefs))
	}

	refType, err := typeRefs[refID](decoder)
	if err != nil {
		return nil, err
	}

	return NewContentType(refType), nil
}

func readYArray(decoder *UpdateDecoderV1) (IAbstractType, error) {
	return NewYArray(), nil
}

func readYMap(decoder *UpdateDecoderV1) (IAbstractType, error) {
	return NewYMap(nil), nil
}

func readYText(decoder *UpdateDecoderV1) (IAbstractType, error) {
	return NewYText(""), nil
}

func readYXmlElement(decoder *UpdateDecoderV1) (IAbstractType, error) {
	key, err := decoder.ReadKey()
	if err != nil {
		return nil, err
	}

	return NewYXmlElement(key), nil
}

func readYXmlFragment(decoder *UpdateDecoderV1) (IAbstractType, error) {
	return NewYXmlFragment(), nil
}

func readYXmlHook(decoder *UpdateDecoderV1) (IAbstractType, error) {
	key, err := decoder.ReadKey()
	if err != nil {
		return nil, err
	}

	return NewYXmlHook(key), nil
}

func readYXmlText(decoder *UpdateDecoderV1) (IAbstractType, error) {
	return NewYXmlText(), nil
}
