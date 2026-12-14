import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { resetDatabase, makeTenant, login, as, teardown } from './helpers/context.js';

// Regression: with many tasks that share a sort key (no due date), a page of 50 came back in
// arbitrary order, so a task moved on the board could drop off the page and vanish.
describe('Task list paging is stable', () => {
  let owner; let emp;
  before(async () => {
    await resetDatabase();
    const T = await makeTenant('boardco', 'BASIC');
    owner = as('boardco', (await login('boardco', T.ownerEmail)).token);
    const hq = (await owner.get('/branches')).body.data[0];
    emp = (await owner.post('/employees').send({ firstName: 'Dev', lastName: 'Test', joinedOn: '2024-01-01', branchId: hq.id })).body.data;
    for (let i = 1; i <= 60; i += 1) {
      const r = await owner.post('/tasks').send({ title: `Task ${i}`, assigneeId: emp.id });
      assert.equal(r.status, 201, JSON.stringify(r.body));
    }
  });
  after(teardown);

  it('keeps tasks without a due date in number order, before and after an update', async () => {
    const page = async () => (await owner.get('/tasks?view=all&status=open&sort=dueOn&order=asc&pageSize=50')).body.data;
    const first = await page();
    assert.deepEqual(first.map((k) => k.key), Array.from({ length: 50 }, (_, i) => `T-${i + 1}`));
    const moved = first.find((k) => k.key === 'T-2');
    const r = await owner.patch(`/tasks/${moved.id}`).send({ status: 'IN_PROGRESS' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const after = await page();
    const t2 = after.find((k) => k.key === 'T-2');
    assert.ok(t2, 'moved task is still on the first page');
    assert.equal(t2.status, 'IN_PROGRESS');
    assert.deepEqual(after.map((k) => k.key), first.map((k) => k.key));
  });
});
