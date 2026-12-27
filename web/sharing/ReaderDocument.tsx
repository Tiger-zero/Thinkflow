import { Extension, getSchema } from '@tiptap/core'
import { DOMSerializer, type DOMOutputSpec, type Node } from '@tiptap/pm/model'
import { useLayoutEffect, useRef, useState } from 'react'
import { manuscriptExtensions } from '../editor/schema'
import { isId, localAssetId } from '../links'
import type { Doc } from '../model'
import '../editor/editor.css'

// Old media may identify a file only by a local src or href. Retain those
// fields on import without rendering them or changing the writer's schema.
const legacyMedia = Extension.create({
  name: 'legacyMedia',
  addGlobalAttributes: () => [
    { types: ['image', 'attachment'], attributes: { href: { rendered: false } } },
    { types: ['attachment'], attributes: { src: { rendered: false } } },
  ],
})
export const schema = getSchema([...manuscriptExtensions, legacyMedia])
const base = DOMSerializer.fromSchema(schema)

// Rewrite before creating DOM nodes. Even detached <img> elements can start a
// request. Never change the shared schema or mount a writer on a reading URL.
export function readerSerializer(share: string) {
  if (!isId(share)) throw Error('分享链接无效。')
  const href = (id: string) => '/api/shared/' + share + '/assets/' + id
  const asset = (node: Node): DOMOutputSpec => {
    const id = node.attrs.assetId ?? localAssetId(node.attrs.src || node.attrs.href || '')
    const spec = base.nodes[node.type.name](node)
    if (!isId(id) || !Array.isArray(spec)) return ['span', '附件不可用']
    const [tag, attrs, ...content] = spec
    return [tag, {...attrs, [tag === 'img' ? 'src' : 'href']: href(id)}, ...content]
  }
  return new DOMSerializer({...base.nodes, image: asset, attachment: asset}, {
    ...base.marks,
    link(mark) {
      const id = localAssetId(mark.attrs.href ?? '')
      return id ? ['a', {href:href(id), download:''}, 0] : ['span', 0]
    },
  })
}

export default function ReaderDocument({ share, doc }: { share: string; doc: Doc }) {
  const body = useRef<HTMLDivElement>(null)
  const [failed,setFailed] = useState(false)
  useLayoutEffect(() => {
    const element = body.current!
    try {
      const content = schema.nodeFromJSON(doc).content
      const fragment = readerSerializer(share).serializeFragment(content)
      fragment.querySelectorAll('input').forEach(input => { input.disabled = true })
      element.replaceChildren(fragment)
      setFailed(false)
    } catch {
      setFailed(true)
    }
    return () => element.replaceChildren()
  }, [share, doc])
  return <div className="ws-preview">
    <div ref={body} className="tiptap editor-prose" role="document" aria-label="分享正文" contentEditable={false} />
    {failed && <p role="alert">无法显示此版本的正文，请联系分享者。</p>}
  </div>
}
