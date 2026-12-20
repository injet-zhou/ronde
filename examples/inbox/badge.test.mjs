import { strict as assert } from "node:assert";
import { test } from "node:test";
import { badge } from "./badge.mjs";
import { renderInbox } from "./inbox.mjs";
test("隐藏零条未读，正常显示两位数", () => {
  assert.equal(badge(0), "");
  assert.equal(badge(8), "8");
  assert.equal(badge(99), "99");
});

test("未读为零时隐藏圆点和角标，有消息时使用当前主题", () => {
  const empty = renderInbox({ unread: 0 });
  assert.doesNotMatch(empty, /<circle|>0<\/text>/);
  const inbox = renderInbox({ accent: "#185d58", unread: 42 });
  assert.match(inbox, />收件箱<\/text>/);
  assert.match(inbox, />42<\/text>/);
  assert.equal(inbox.match(/fill="#185d58"/g)?.length, 3);
});
