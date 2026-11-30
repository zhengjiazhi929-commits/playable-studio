import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { linkSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { problem } from '../core/errors.mjs';

// The database can move with the project library. Only the original machine has this key.
export class ModelSecrets {
  constructor(path) {
    this.path = path;
  }

  key(create = false) {
    if (this.cachedKey) return this.cachedKey;
    try {
      const bytes = readFileSync(this.path);
      if (bytes.length !== 32) throw Error();
      this.cachedKey = bytes;
      return bytes;
    } catch (error) {
      if (error.code !== 'ENOENT') throw problem(500, '无法读取本机模型密钥文件，请检查权限和文件内容。');
      if (!create) return null;
    }
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    const temporary = this.path + '.' + randomBytes(12).toString('hex');
    try {
      writeFileSync(temporary, randomBytes(32), { flag: 'wx', mode: 0o600 });
      try {
        // Publish an entire key in one step, even if another workspace starts at the same time.
        linkSync(temporary, this.path);
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
      }
    } finally {
      try {
        unlinkSync(temporary);
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
    return this.key();
  }

  encrypt(provider, apiKey) {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key(true), iv);
    cipher.setAAD(Buffer.from(JSON.stringify([provider.id, provider.baseUrl])));
    const bytes = Buffer.concat([cipher.update(apiKey, 'utf8'), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), bytes]).toString('base64');
  }

  decrypt(provider) {
    const key = this.key();
    if (!key) return '';
    const bytes = Buffer.from(provider.sealedKey, 'base64');
    try {
      const cipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
      cipher.setAAD(Buffer.from(JSON.stringify([provider.id, provider.baseUrl])));
      cipher.setAuthTag(bytes.subarray(12, 28));
      return Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString('utf8');
    } catch {
      // A library copied to another computer keeps its provider and model choices.
      return '';
    }
  }
}
