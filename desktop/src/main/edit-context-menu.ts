import { Menu, type WebContents } from 'electron';

export function installNativeEditContextMenu(contents: WebContents): void {
  contents.on('context-menu', (event, params) => {
    if (!params.isEditable) return;
    event.preventDefault();
    const { editFlags } = params;
    Menu.buildFromTemplate([
      { label: '撤销', role: 'undo', enabled: editFlags.canUndo },
      { label: '重做', role: 'redo', enabled: editFlags.canRedo },
      { type: 'separator' },
      { label: '剪切', role: 'cut', enabled: editFlags.canCut },
      { label: '复制', role: 'copy', enabled: editFlags.canCopy },
      { label: '粘贴', role: 'paste', enabled: editFlags.canPaste },
      { label: '删除', role: 'delete', enabled: editFlags.canDelete },
      { type: 'separator' },
      { label: '全选', role: 'selectAll', enabled: editFlags.canSelectAll },
    ]).popup();
  });
}
