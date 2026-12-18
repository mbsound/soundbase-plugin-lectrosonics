// Group tuning and its frequency list share a row in the settings dialog,
// which lays a section's visible fields out two to a row in order. So on
// every model with group tuning, Group tuning opens its section and its
// lists follow it directly: whatever else is hidden, the pair starts a row.

import test from 'node:test';
import assert from 'node:assert/strict';
import { PROFILES } from '../driver/profiles/index.js';

const withGroups = PROFILES.filter((p) => p.properties().some((x) => x.id === 'groupTuning'));

test('the models with group tuning are the DSQD, IFBT2, OctoPack2 and Venue 2', () => {
  assert.deepEqual(withGroups.map((p) => p.key).sort(), ['dsqd', 'ifbt2', 'octopack2', 'venue2']);
});

for (const profile of withGroups) {
  test(`${profile.model}: Group tuning opens its section and its lists follow it`, async () => {
    const sim = profile.createSimulator();
    const port = await sim.start();
    const d = profile.createDevice({ host: '127.0.0.1', port });
    try {
      await d.open();
      const props = profile.properties(d);
      const tunings = props.filter((p) => p.id === 'groupTuning');
      assert.ok(tunings.length > 0);
      assert.ok(props.some((p) => p.id.startsWith('groupEntry')), 'the simulator has a group with entries');
      for (const t of tunings) {
        // the fields a channel's dialog shows in this section, in order
        const forChannel = (p) => p.scope !== 'channel' || p.channelIndex == null || t.channelIndex == null || p.channelIndex === t.channelIndex;
        const section = props.filter((p) => p.group === t.group && forChannel(p));
        assert.equal(section[0], t, `${profile.model}: Group tuning is first in "${t.group}"`);
        const entries = section.slice(1).findIndex((p) => !p.id.startsWith('groupEntry'));
        const lists = section.slice(1, entries < 0 ? undefined : entries + 1);
        assert.ok(lists.every((p) => p.id.startsWith('groupEntry')));
        assert.equal(lists.length, section.filter((p) => p.id.startsWith('groupEntry')).length, 'every list follows Group tuning directly');
        for (const l of lists) assert.equal(l.visibleWhen?.property, 'groupTuning', `${l.id} shows only with its group`);
      }
    } finally {
      d.close();
      await sim.stop();
    }
  });
}
