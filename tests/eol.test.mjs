import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  KIT,
  makeRepo,
  installRepo,
  cleanup,
  runTrail,
  runInstall,
  git,
  write,
  read,
  exists,
  activeTaskId,
  writeBrief,
} from './helpers.mjs';
import { sha256File, sha256FileCanonical, sha256TextCanonical, matchesManagedHash } from '../.trail/lib/util.mjs';

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const crlf = (text) => text.replace(/\r?\n/g, '\r\n');

function toCrlf(repo, relPath) {
  write(repo, relPath, crlf(read(repo, relPath)));
}

function writeManifest(repo, manifest) {
  write(repo, '.trail/.install-manifest.json', `${JSON.stringify(manifest, null, 2)}\n`);
}

test('A1 新克隆在 core.autocrlf=true 下受管文本保持 LF（.gitattributes）', () => {
  const attrs = fs.readFileSync(path.join(KIT, '.gitattributes'), 'utf8');
  assert.match(attrs, /^\*\s+text=auto\s+eol=lf\s*$/m);
  const sampleRel = '.agents/skills/trail-think/SKILL.md';
  const sample = fs.readFileSync(path.join(KIT, ...sampleRel.split('/')), 'utf8');
  const origin = makeRepo();
  const control = makeRepo();
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'trail-eol-clone-'));
  try {
    write(origin, '.gitattributes', attrs);
    write(origin, sampleRel, sample);
    write(origin, 'sample.txt', 'line1\nline2\n');
    git(origin, ['add', '-A']);
    git(origin, ['commit', '-m', 'chore: add eol rules']);
    write(control, sampleRel, sample);
    git(control, ['add', '-A']);
    git(control, ['commit', '-m', 'chore: add sample without attributes']);

    // 对照：没有 .gitattributes 时，autocrlf=true 的新克隆确实会被转成 CRLF。
    const bad = path.join(parent, 'bad');
    git(parent, ['-c', 'core.autocrlf=true', 'clone', control, bad]);
    assert.ok(fs.readFileSync(path.join(bad, ...sampleRel.split('/')), 'utf8').includes('\r\n'), '对照克隆应被 autocrlf 转成 CRLF');

    const ok = path.join(parent, 'ok');
    git(parent, ['-c', 'core.autocrlf=true', 'clone', origin, ok]);
    const cloned = fs.readFileSync(path.join(ok, ...sampleRel.split('/')), 'utf8');
    assert.equal(cloned.includes('\r'), false, '有 .gitattributes 时新克隆应保持 LF');
    assert.equal(cloned, sample);
    const eol = git(ok, ['ls-files', '--eol', sampleRel]).stdout;
    assert.match(eol, /i\/lf\s+w\/lf/);

    // 在 LF 新克隆里安装：清单写规范哈希，check 与 doctor 都通过。
    const r = runInstall(ok, ['--dsh', '--zcode']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const manifest = JSON.parse(read(ok, '.trail/.install-manifest.json'));
    assert.equal(manifest.files[sampleRel], sha256TextCanonical(sample));
    assert.equal(manifest.files[sampleRel], sha256(sample));
    const chk = runInstall(ok, ['--check']);
    assert.equal(chk.status, 0, chk.stdout + chk.stderr);
    const doc = runTrail(ok, ['doctor']);
    assert.equal(doc.status, 0, doc.stdout + doc.stderr);
  } finally {
    cleanup(origin);
    cleanup(control);
    cleanup(parent);
  }
});

test('A1 清单为 LF 规范哈希时，CRLF 用户项目经 --check、doctor 一致，重装按升级而非冲突', () => {
  const repo = makeRepo();
  try {
    installRepo(repo, { extra: ['--dsh', '--zcode'] });
    const manifestPath = '.trail/.install-manifest.json';
    const manifest = JSON.parse(read(repo, manifestPath));
    // 全部受管文本转成 CRLF，模拟 core.autocrlf=true 的已有用户项目经 Git 往返。
    for (const rel of Object.keys(manifest.files)) toCrlf(repo, rel);
    let r = runInstall(repo, ['--check']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /受管文件与安装清单一致/);
    r = runTrail(repo, ['doctor']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /受管文件 — \d+ 个与 manifest 一致/);

    // kit 内容没变：重装为「相同」，不因 CRLF 覆盖或报冲突。
    r = runInstall(repo, ['--dsh', '--zcode']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /复制 0 · 升级 0 · 覆盖 0/);
    assert.doesNotMatch(r.stdout, /冲突 \d/);

    // 目标是被升级前的旧版本（CRLF），清单记录旧内容的规范哈希：应识别为升级。
    const target = '.zcode/commands/trail-debug.md';
    const current = fs.readFileSync(path.join(KIT, ...target.split('/')), 'utf8');
    const oldContent = `${current.trimEnd()}\n\n<!-- old installed version -->\n`;
    write(repo, target, crlf(oldContent));
    manifest.files[target] = sha256TextCanonical(oldContent);
    writeManifest(repo, manifest);
    r = runInstall(repo, ['--dsh', '--zcode']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /升级 1/);
    assert.doesNotMatch(r.stdout, /冲突 \d/);
    assert.equal(read(repo, target), current);
    assert.equal(JSON.parse(read(repo, manifestPath)).files[target], sha256TextCanonical(current));
    r = runInstall(repo, ['--check']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
  } finally {
    cleanup(repo);
  }
});

test('A1 旧清单的原始字节哈希（CRLF/LF）仍被识别，升级与卸载不被换行误伤', () => {
  const repo = makeRepo();
  const repo2 = makeRepo();
  try {
    installRepo(repo, { extra: ['--dsh', '--zcode'] });
    const manifestPath = '.trail/.install-manifest.json';
    const manifest = JSON.parse(read(repo, manifestPath));
    const target = '.agents/skills/trail-think/SKILL.md';
    const current = read(repo, target);
    const oldContent = `${current.trimEnd()}\n\n<!-- old committed version -->\n`;

    // 1) 旧清单记录 CRLF 原始字节哈希，目标也是 CRLF。
    write(repo, target, crlf(oldContent));
    manifest.files[target] = sha256(crlf(oldContent));
    writeManifest(repo, manifest);
    let r = runInstall(repo, ['--check']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    r = runTrail(repo, ['doctor']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /受管文件 — \d+ 个与 manifest 一致/);
    assert.equal(matchesManagedHash(path.join(repo, ...target.split('/')), manifest.files[target]), true);

    // 2) 同一份旧清单，目标经 Git 往返变回 LF：仍一致。
    write(repo, target, oldContent);
    r = runInstall(repo, ['--check']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(runTrail(repo, ['doctor']).status, 0);

    // 3) 正常重装识别为升级而不是冲突。
    r = runInstall(repo, ['--dsh', '--zcode']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /升级 1/);
    assert.doesNotMatch(r.stdout, /冲突 \d/);
    assert.equal(read(repo, target), current);
    assert.equal(JSON.parse(read(repo, manifestPath)).files[target], sha256TextCanonical(current));

    // 4) 旧清单 LF 原始哈希 + 目标 CRLF 也能 check/doctor。
    const m2 = JSON.parse(read(repo, manifestPath));
    write(repo, target, crlf(oldContent));
    m2.files[target] = sha256(oldContent);
    writeManifest(repo, m2);
    r = runInstall(repo, ['--check']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(runTrail(repo, ['doctor']).status, 0);

    // 5) 旧清单 + 目标 CRLF 卸载：匹配旧哈希的受管文件应被删除，而不是当作被改过保留。
    const rUn = runInstall(repo, ['--uninstall']);
    assert.equal(rUn.status, 0, rUn.stdout + rUn.stderr);
    assert.equal(exists(repo, target), false, '旧清单哈希匹配的 CRLF 受管文件应被卸载');

    // 6) 真正改动内容仍被识别：换行容忍不能掩盖用户修改。
    installRepo(repo2, { extra: ['--dsh', '--zcode'] });
    const m3Path = '.trail/.install-manifest.json';
    const m3 = JSON.parse(read(repo2, m3Path));
    const t2 = '.agents/skills/trail-think/SKILL.md';
    write(repo2, t2, `${crlf(read(repo2, t2).trimEnd())}\n\n<!-- real user edit -->\n`);
    r = runInstall(repo2, ['--check'], { allowFail: true });
    assert.equal(r.status, 1);
    assert.match(r.stdout, /不一致/);
    r = runInstall(repo2, ['--dsh', '--zcode'], { allowFail: true });
    assert.equal(r.status, 1);
    assert.match(r.stdout, /冲突 1/);
    assert.equal(JSON.parse(read(repo2, m3Path)).files[t2], m3.files[t2]);
  } finally {
    cleanup(repo);
    cleanup(repo2);
  }
});

test('A1 非文本日志哈希保持原始字节：sha256File 不被换行归一化', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trail-eol-log-'));
  const repo = makeRepo();
  try {
    const crlfText = 'line1\r\nline2\r\n';
    const lfText = 'line1\nline2\n';
    const a = path.join(dir, 'a.log');
    fs.writeFileSync(a, crlfText, 'utf8');
    const b = path.join(dir, 'b.log');
    fs.writeFileSync(b, lfText, 'utf8');
    assert.equal(sha256File(a), sha256(crlfText));
    assert.notEqual(sha256File(a), sha256File(b));
    assert.equal(sha256FileCanonical(a), sha256FileCanonical(b));
    assert.equal(matchesManagedHash(a, sha256(lfText)), true, '旧清单 LF 哈希应兼容 CRLF 文本');
    assert.equal(matchesManagedHash(a, sha256('other')), false);

    installRepo(repo, { extra: ['--dsh', '--zcode'] });
    runTrail(repo, ['new', 'log-hash', '--title', '日志哈希']);
    const id = activeTaskId(repo);
    writeBrief(repo, id);
    runTrail(repo, ['approve', id, '--note', '照录原话']);
    const r = runTrail(repo, ['verify', '--cmd', `node -e "process.stdout.write('a\\r\\nb\\r\\n')"`]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const evText = read(repo, `.trail/tasks/${id}/evidence.md`);
    const line = evText.split(/\r?\n/).filter((l) => l.startsWith('<!-- trail-evidence ')).pop();
    const ev = JSON.parse(line.slice('<!-- trail-evidence '.length, -' -->'.length));
    const log = ev.checks[0].log;
    const logText = read(repo, log);
    assert.ok(logText.includes('\r\n'), `verify 日志应保留命令输出的 CRLF：${JSON.stringify(logText)}`);
    assert.equal(ev.checks[0].logSha256, sha256File(path.join(repo, ...log.split('/'))));
    assert.equal(ev.checks[0].logSha256, sha256(logText));
    assert.notEqual(ev.checks[0].logSha256, sha256TextCanonical(logText), '日志哈希不能按文本规范哈希归一化');
  } finally {
    cleanup(dir);
    cleanup(repo);
  }
});
