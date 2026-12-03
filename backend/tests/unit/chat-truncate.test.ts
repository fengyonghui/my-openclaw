/**
 * Bug #25 回归测试：resend 截断不得删掉 fromMessageId 本身
 *
 * 现场：POST /:id/resend 传第一条 user 消息 id →
 *   deleteMessagesFrom（含本条删除）→ slice(0,0) 把整个对话删光 →
 *   runChatLLMStream 拿空历史 → 上游 400 "chat content is empty"。
 * 修复：拆出 deleteMessagesAfter（保留本条，只删之后），resend 走它。
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { ProjectDataService } from '../../src/services/ProjectDataService';

describe('deleteMessagesAfter / deleteMessagesFrom 语义分离（Bug #25）', () => {
  let tmpDir: string;
  let dataService: ProjectDataService;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openclaw-chat-test-'));
    dataService = new ProjectDataService(tmpDir);
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function buildChat(): { chatId: string; msgIds: string[] } {
    const chat = dataService.createChat('测试会话', 'proj-1');
    const msgIds: string[] = [];
    const roles = ['user', 'assistant', 'user', 'assistant'];
    for (const role of roles) {
      dataService.addMessage(chat.id, { role, content: `msg-${role}-${msgIds.length}` });
      const saved = dataService.getChat(chat.id)!;
      msgIds.push(saved.messages[saved.messages.length - 1].id);
    }
    return { chatId: chat.id, msgIds };
  }

  it('resend 语义：截断第一条消息之后 → 该消息本身保留，历史不为空', () => {
    const { chatId, msgIds } = buildChat();

    dataService.deleteMessagesAfter(chatId, msgIds[0]); // resend 第一条 user

    const chat = dataService.getChat(chatId)!;
    expect(chat.messages.length).toBe(1);
    expect(chat.messages[0].id).toBe(msgIds[0]);
    expect(chat.messages[0].role).toBe('user');
  });

  it('resend 语义：截断中间消息之后 → 保留该消息及其之前的所有消息', () => {
    const { chatId, msgIds } = buildChat();

    dataService.deleteMessagesAfter(chatId, msgIds[2]); // resend 第二条 user

    const chat = dataService.getChat(chatId)!;
    expect(chat.messages.length).toBe(3);
    expect(chat.messages.map((m: any) => m.id)).toEqual([msgIds[0], msgIds[1], msgIds[2]]);
  });

  it('删除按钮语义：deleteMessagesFrom 仍删除本条及之后（原行为不变）', () => {
    const { chatId, msgIds } = buildChat();

    dataService.deleteMessagesFrom(chatId, msgIds[2]);

    const chat = dataService.getChat(chatId)!;
    expect(chat.messages.length).toBe(2);
    expect(chat.messages.map((m: any) => m.id)).toEqual([msgIds[0], msgIds[1]]);
  });

  it('messageId 不存在时不做任何修改', () => {
    const { chatId } = buildChat();
    const before = dataService.getChat(chatId)!;

    dataService.deleteMessagesAfter(chatId, '999999');
    dataService.deleteMessagesFrom(chatId, '999999');

    const after = dataService.getChat(chatId)!;
    expect(after.messages.length).toBe(before.messages.length);
  });
});
