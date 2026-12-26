const { createRestartSchedule } = require("../scripts/server-lifecycle");

describe("計画再起動のスケジュール", () => {
  beforeEach(() => jest.useFakeTimers({ now: new Date("2026-11-21T23:58:00+09:00") }));
  afterEach(() => jest.useRealTimers());

  test("JSTの指定時刻から5分待機し、日付をまたいでも一度だけ実行する", () => {
    const onNotice = jest.fn();
    const onRestart = jest.fn();
    const schedule = createRestartSchedule({ onNotice, onRestart });
    schedule.configure(true, "23:59");

    jest.advanceTimersByTime(59_999);
    expect(onNotice).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1);
    expect(onNotice).toHaveBeenCalledWith("23:59");
    jest.advanceTimersByTime(299_999);
    expect(onRestart).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1);
    expect(onRestart).toHaveBeenCalledTimes(1);
    expect(onNotice).toHaveBeenCalledTimes(1);

    // 日付をまたいだ後は翌日分の予告を受け付ける。
    schedule.configure(true, "0:04");
    expect(onNotice).toHaveBeenCalledTimes(2);
    schedule.stop();
  });

  test("同日中は時刻設定を再適用しても重複せず、停止時に予告を取り消す", () => {
    jest.setSystemTime(new Date("2026-11-21T03:00:00+09:00"));
    const onNotice = jest.fn();
    const onRestart = jest.fn();
    const schedule = createRestartSchedule({ onNotice, onRestart });
    schedule.configure(true, "3:00");
    jest.advanceTimersByTime(5 * 60 * 1000);
    schedule.configure(true, "3:05");
    expect(onNotice).toHaveBeenCalledTimes(1);
    expect(onRestart).toHaveBeenCalledTimes(1);

    jest.advanceTimersByTime(24 * 60 * 60 * 1000);
    expect(onNotice).toHaveBeenCalledTimes(2);
    schedule.stop();
    jest.advanceTimersByTime(5 * 60 * 1000);
    expect(onRestart).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
  });
});
