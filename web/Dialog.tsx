import { Suspense, useLayoutEffect, useRef, type ReactNode } from 'react'
import { Tool } from './Controls'
import type { Page } from './data'
import type { InsertChild } from './pages/creation'

const titleOf = {
  new: '新建页面',
  copy: '创建页面副本',
  child: '新建子页',
  rename: '重命名页面',
  move: '移动页面',
  delete: '移到回收站',
  trash: '回收站',
  search: '搜索工作区',
  stats: '文档统计',
  history: '版本历史',
  retention: '历史版本保留',
  backups: '备份与恢复',
  sharing: '只读分享',
  compare: '对照版本',
  recover: '找回其他草稿',
  settings: '工作区设置',
  logout: '退出登录',
  exchange: '导入与导出',
}

export type Modal = {
  type: keyof typeof titleOf
  page?: Page
  parentId?: string
  insertChild?: InsertChild
}

type DialogProps = ({ type: Modal['type'] } | { title: string }) & { close: () => void; children: ReactNode }

export default function Dialog(props: DialogProps) {
  const { close, children } = props
  const title = 'title' in props ? props.title : titleOf[props.type]
  const ref = useRef<HTMLDialogElement>(null)
  useLayoutEffect(() => {
    const node = ref.current!
    node.showModal()
    return () => node.close()
  }, [])
  return (
    <dialog
      ref={ref}
      className="ws-dialog"
      aria-label={title}
      onCancel={(e) => {
        e.preventDefault()
        close()
      }}
      onClick={(e) => {
        if (e.target === ref.current) close()
      }}
    >
      <section>
        <header>
          <h2>{title}</h2>
          <Tool name="close" label="关闭" click={close} />
        </header>
        <Suspense fallback={<p role="status">正在加载{title}…</p>}>{children}</Suspense>
      </section>
    </dialog>
  )
}
