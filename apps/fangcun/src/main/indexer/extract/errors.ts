/** 抽取失败原因：message 直接给人看（写进 files.detail / UI 提示） */
export class ExtractError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ExtractError';
  }
}
