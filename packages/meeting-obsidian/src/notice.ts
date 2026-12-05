import { Notice } from 'obsidian';

export function showNotice(message: string, timeout?: number): Notice {
  return new Notice(message, timeout);
}
