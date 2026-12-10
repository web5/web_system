/**
 * asr.service.spec.ts —— W1 Phase 3 · L-1 语音链路卡（形状闸门）单测
 *
 * 判据来源（写死、不从被测实现推导，避免「实现错 + oracle 错」互相印证）：
 *   - `308` §3.2 GATE()：SecretId `AKID` 前缀 + 全 [A-Za-z0-9] + 30≤len≤64；
 *     SecretKey 全 [A-Za-z0-9] + 30≤len≤64 + 非占位(len>12)；**不要求 64hex、也不要求非 hex**。
 *   - `303-V19` 形状合规 → configured=true；`303-V5` 形状不合规（10 位占位）→ configured=false。
 *
 * 零明文：全部为 mock 形状值（非零真实凭据），只测形状判定，不触发任何云请求。
 */
import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AsrService } from './asr.service';
import { AsrController } from './asr.controller';

/** 用给定形状的 mock 凭据构造服务（仅键名→形状值，不打印值） */
function makeService(secretId: string, secretKey: string): AsrService {
  const cfg = {
    get: (key: string) =>
      key === 'TENCENT_SECRET_ID'
        ? secretId
        : key === 'TENCENT_SECRET_KEY'
          ? secretKey
          : undefined,
  } as unknown as ConfigService;
  return new AsrService(cfg);
}

// mock 形状夹具（全为合成值，与任何真实凭据无关）
const ID_OK = 'AKID' + 'a'.repeat(32); // 36 位，AKID+32 字母数字
const KEY_OK = 'b'.repeat(32); // 32 位字母数字
const ID_PLACEHOLDER = '1234567890'; // 10 位占位
const KEY_PLACEHOLDER = '1234567890'; // 10 位占位
const KEY_ALL_HEX_32 = '0123456789abcdef0123456789abcdef'; // 真实偶发的全 hex 32 位合法 key

describe('AsrService.isAvailable —— 308 §3.2 形状闸门', () => {
  beforeAll(() => {
    // 静音构造函数日志（本测试只关心形状判定结果）
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => {});
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
  });
  afterAll(() => jest.restoreAllMocks());

  it('308-V2 / 303-V19：36+32 字母数字形状合规 → isAvailable()=true', () => {
    expect(makeService(ID_OK, KEY_OK).isAvailable()).toBe(true);
  });

  it('308-V3 / 303-V5：10 位占位形状不合规 → isAvailable()=false（fail-closed，修掉假阳）', () => {
    expect(makeService(ID_PLACEHOLDER, KEY_PLACEHOLDER).isAvailable()).toBe(false);
  });

  it('4096 防呆：32 位全 hex 的 SecretKey 合法，不得被误杀（不写「必须非 hex」）', () => {
    expect(makeService(ID_OK, KEY_ALL_HEX_32).isAvailable()).toBe(true);
  });

  it('删除「必须 64hex」正向约束：32 位字母数字（非 hex）SecretKey 判 PASS', () => {
    expect(makeService(ID_OK, KEY_OK).isAvailable()).toBe(true);
  });

  it('ID 非 AKID 前缀 → 不可用', () => {
    expect(makeService('XXXX' + 'a'.repeat(32), KEY_OK).isAvailable()).toBe(false);
  });

  it('ID 含非字母数字字符 → 不可用', () => {
    expect(makeService('AKID' + 'a'.repeat(31) + '-', KEY_OK).isAvailable()).toBe(false);
  });

  it('ID 长度 <30 或 >64 → 不可用', () => {
    expect(makeService('AKID' + 'a'.repeat(10), KEY_OK).isAvailable()).toBe(false);
    expect(makeService('AKID' + 'a'.repeat(70), KEY_OK).isAvailable()).toBe(false);
  });

  it('KEY 含非字母数字字符 → 不可用', () => {
    expect(makeService(ID_OK, 'b'.repeat(31) + '_').isAvailable()).toBe(false);
  });

  it('KEY 长度 >12 但 <30 → 不可用（key_len_ok=false）', () => {
    expect(makeService(ID_OK, 'b'.repeat(20)).isAvailable()).toBe(false);
  });

  it('KEY 长度 >64 → 不可用', () => {
    expect(makeService(ID_OK, 'b'.repeat(70)).isAvailable()).toBe(false);
  });

  it('KEY 为 10 位占位 → 不可用（key_placeholder=true）', () => {
    expect(makeService(ID_OK, KEY_PLACEHOLDER).isAvailable()).toBe(false);
  });

  it('任一凭据缺失（空串）→ 不可用', () => {
    expect(makeService('', KEY_OK).isAvailable()).toBe(false);
    expect(makeService(ID_OK, '').isAvailable()).toBe(false);
  });
});

describe('AsrController.health —— /health configured 接线', () => {
  beforeAll(() => {
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => {});
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
  });
  afterAll(() => jest.restoreAllMocks());

  it('形状合规 → { configured: true }，且响应不含任何凭据信息', () => {
    const health = new AsrController(makeService(ID_OK, KEY_OK)).health();
    expect(health).toEqual({ configured: true });
    expect(Object.keys(health)).toEqual(['configured']);
  });

  it('形状不合规（占位）→ { configured: false }，前端据此置灰麦克风（303-V5）', () => {
    const health = new AsrController(makeService(ID_PLACEHOLDER, KEY_PLACEHOLDER)).health();
    expect(health).toEqual({ configured: false });
  });
});

describe('AsrService.recognize —— 5MB 业务闸门（超限必抛，fail-closed 不触云）', () => {
  beforeAll(() => {
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => {});
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
  });
  afterAll(() => jest.restoreAllMocks());

  it('9803：形状合规凭据 + 超限音频 → rejects「音频过长，请缩短后重试」（绝不触云/不计费）', async () => {
    const svc = makeService(ID_OK, KEY_OK);
    // 6_990_508 base64 字符 → rawLen=floor(6_990_508*3/4)=5,242,881 > 5MB(5,242,880) 必抛；
    // 相邻少 1 字符的值会落在 5,242,880 而放行真打腾讯云，故只补本正例、禁补放行反例。
    await expect(svc.recognize('a'.repeat(6_990_508), 'mp3')).rejects.toThrow('音频过长，请缩短后重试');
  });
});
