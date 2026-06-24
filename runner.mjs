/**
 * 교환율 모니터링 로컬 스케줄러
 *
 * A + B-1 : 평일 10시~18시 매시간
 * B-2 + D : 매주 월요일 오전 10시 (KST)
 *
 * 실행: node runner.mjs
 */

import 'dotenv/config';
import cron from 'node-cron';
import { spawn } from 'child_process';
import path from 'path';
import { fileURLToPath } from 'url';
import fs from 'fs';
import mcp from './lib/mcp-client.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// 예기치 않은 오류로 인한 프로세스 종료 방지
process.on('uncaughtException', (err) => {
  console.error('[runner] uncaughtException (프로세스 유지):', err.message);
});
process.on('unhandledRejection', (reason) => {
  console.error('[runner] unhandledRejection (프로세스 유지):', reason?.message ?? reason);
});
const LAST_RUN_FILE    = path.join(__dirname, '.last_hourly_run');
const LAST_WEEKLY_FILE = path.join(__dirname, '.last_weekly_run');

// 서버 연결 상태 추적
let wasServerUp = null; // null=최초미확인, true=연결, false=단절
let catchupNeeded = false;
let disconnectedAt = null;
let isHourlyRunning = false;

async function keepAlive() {
  try {
    await mcp.call('run_query', { sql: 'SELECT 1' });
    await mcp.close();
    console.log('[runner] ♥ MCP ping OK');
    if (wasServerUp === false) {
      const downMin = disconnectedAt ? Math.round((Date.now() - disconnectedAt) / 60000) : '?';
      console.log(`[runner] 🔄 서버 재연결 감지 (${downMin}분 단절) — 즉시 캐치업 실행`);
      catchupNeeded = true;
      runHourly().catch(err => console.error('[runner] 캐치업 오류:', err));
    }
    wasServerUp = true;
  } catch {
    console.log('[runner] ♥ MCP ping 실패 — 내부 서버 미연결 또는 MCP 서버 다운');
    if (wasServerUp === true) {
      disconnectedAt = Date.now();
      console.log('[runner] ⚠ 서버 단절 감지');
    }
    wasServerUp = false;
    await mcp.close();
  }
}

// 20분마다 MCP ping (연결 유지 + 재연결 감지)
cron.schedule('*/20 * * * *', keepAlive, { timezone: 'Asia/Seoul' });

async function runMonitor(scriptName, retries = 1) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    const code = await new Promise((resolve) => {
      console.log(`\n[runner] ▶ ${scriptName} 시작 — ${new Date().toLocaleString('ko-KR')}${attempt > 0 ? ` (재시도 ${attempt})` : ''}`);
      const child = spawn('node', [path.join(__dirname, 'monitors', scriptName)], {
        env: process.env,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: false,
        windowsHide: true,
      });
      child.stdout.on('data', d => process.stdout.write(d));
      child.stderr.on('data', d => process.stderr.write(d));
      child.on('close', (code) => {
        console.log(`[runner] ■ ${scriptName} 종료 (exit ${code})`);
        resolve(code);
      });
    });
    if (code === 0) return true;
    if (attempt < retries) {
      console.log(`[runner] ⚠ ${scriptName} 실패 (exit ${code}), 5초 후 재시도...`);
      await new Promise(r => setTimeout(r, 5000));
    }
  }
  return false;
}

async function runHourly() {
  if (isHourlyRunning) {
    console.log('[runner] runHourly() 이미 실행 중 — 건너뜀');
    return;
  }
  isHourlyRunning = true;
  try {
    if (catchupNeeded) {
      console.log('[runner] 🔄 캐치업 실행 — 단절 구간 포함');
    }
    fs.writeFileSync(LAST_RUN_FILE, new Date().toISOString());
    const aOk = await runMonitor('a_monitor.mjs');
    const bOk = await runMonitor('b1_monitor.mjs');
    if (catchupNeeded && aOk && bOk) {
      catchupNeeded = false;
      console.log('[runner] ✅ 캐치업 완료');
    }
    // 월요일 첫 실행: B-2 + D 마지막에 실행 (파일로 중복 방지 — PM2 재시작 대응)
    if (new Date().getDay() === 1) {
      const today = new Date().toDateString();
      const lastWeekly = fs.existsSync(LAST_WEEKLY_FILE)
        ? fs.readFileSync(LAST_WEEKLY_FILE, 'utf8').trim()
        : '';
      if (lastWeekly !== today) {
        fs.writeFileSync(LAST_WEEKLY_FILE, today);
        await runWeekly();
      }
    }
  } finally {
    isHourlyRunning = false;
  }
}

async function runWeekly() {
  await runMonitor('b2_monitor.mjs');
  await runMonitor('d_monitor.mjs');
}

// 평일 오전 10시 ~ 오후 6시 매시간 (A + B-1)
cron.schedule('0 10-18 * * 1-5', () => {
  runHourly().catch(err => console.error('[runner] hourly 오류:', err));
}, { timezone: 'Asia/Seoul' });


console.log('====================================');
console.log(' 교환율 모니터링 스케줄러 시작');
console.log(' A + B-1 : 평일 10시~18시 매시간');
console.log(' B-2 + D : 매주 월요일 오전 10시');
console.log('====================================');
console.log('');

// 시작 시 즉시 1회 실행 (마지막 실행 이후 1시간 이상 지났을 때만)
try {
  const last = fs.existsSync(LAST_RUN_FILE)
    ? new Date(fs.readFileSync(LAST_RUN_FILE, 'utf8'))
    : new Date(0);
  const minutesSinceLast = (Date.now() - last.getTime()) / 60000;
  if (minutesSinceLast >= 60) {
    console.log(`[runner] 마지막 실행 ${Math.round(minutesSinceLast)}분 전 → 즉시 실행`);
    runHourly().catch(err => console.error('[runner] startup 오류:', err));
  } else {
    console.log(`[runner] 마지막 실행 ${Math.round(minutesSinceLast)}분 전 → 다음 정각에 실행`);
  }
} catch {
  runHourly().catch(err => console.error('[runner] startup 오류:', err));
}
