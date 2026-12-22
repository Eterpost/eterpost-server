// Этап 2: mail-sorter сообщил о возврате одиночного письма и удалил возврат
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { MESSAGE_REQUEST, readMailbox, sendMessage } = require('./lib');


describe('single messages after mail-sorter', function () {
  it('marked the message as bounced', async function () {
    // id письма — из повтора запроса с тем же Idempotency-Key
    const message = (await sendMessage({ ...MESSAGE_REQUEST, wait: true })).json.data;
    assert.equal(message.state, 'bounced');
    assert.equal(message.bounce.kind, 'permanent');
    assert.equal(message.bounce.status, '5.1.1');
  });

  // удаление — флаг \Deleted; письмо исчезает при EXPUNGE (expungeOnClose mail-sorter)
  it('deleted the processed bounce', async function () {
    const bounces = (await readMailbox('noreply@example.com'))
      .filter(item => /\+msg-/.test(item.source));
    assert.equal(bounces.length, 1);
    assert.ok(bounces[0].flags.has('\\Deleted'));
  });
});
