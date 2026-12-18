import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { WebContents } from 'electron';
import { installNativeEditContextMenu } from '../../src/main/edit-context-menu';

const { buildFromTemplate, popup } = vi.hoisted(() => {
  const popup = vi.fn();
  return { popup, buildFromTemplate: vi.fn(() => ({ popup })) };
});

vi.mock('electron', () => ({ Menu: { buildFromTemplate } }));

function contextMenuHandler(contents: WebContents) {
  const on = vi.fn();
  (contents as unknown as { on: typeof on }).on = on;
  installNativeEditContextMenu(contents);
  expect(on).toHaveBeenCalledOnce();
  expect(on.mock.calls[0]?.[0]).toBe('context-menu');
  return on.mock.calls[0]![1] as (
    event: { preventDefault: () => void },
    params: Electron.ContextMenuParams,
  ) => void;
}

function params(isEditable: boolean): Electron.ContextMenuParams {
  return {
    isEditable,
    editFlags: {
      canUndo: true,
      canRedo: false,
      canCut: true,
      canCopy: true,
      canPaste: true,
      canDelete: true,
      canSelectAll: true,
      canEditRichly: false,
    },
  } as Electron.ContextMenuParams;
}

beforeEach(() => {
  buildFromTemplate.mockClear();
  popup.mockClear();
});

describe('原生输入框右键菜单', () => {
  it('可编辑字段提供原生粘贴等编辑命令', () => {
    const handler = contextMenuHandler({} as WebContents);
    const event = { preventDefault: vi.fn() };

    handler(event, params(true));

    expect(event.preventDefault).toHaveBeenCalledOnce();
    const template = buildFromTemplate.mock.calls[0]![0] as Electron.MenuItemConstructorOptions[];
    expect(template.map((item) => item.role)).toEqual([
      'undo', 'redo', undefined, 'cut', 'copy', 'paste', 'delete', undefined, 'selectAll',
    ]);
    expect(template.find((item) => item.role === 'paste')).toMatchObject({ label: '粘贴', enabled: true });
    expect(template.find((item) => item.role === 'redo')).toMatchObject({ enabled: false });
    expect(popup).toHaveBeenCalledOnce();
  });

  it('非编辑区域不拦截原有右键行为', () => {
    const handler = contextMenuHandler({} as WebContents);
    const event = { preventDefault: vi.fn() };

    handler(event, params(false));

    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(buildFromTemplate).not.toHaveBeenCalled();
    expect(popup).not.toHaveBeenCalled();
  });
});
