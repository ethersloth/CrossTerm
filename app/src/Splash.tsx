// Startup overlay on the approved artwork. Every line is a real init step;
// progress is steps finished / steps planned. No timers pad the duration.
import { useEffect, useState } from 'react';
import { backend } from './backend';
import { errText, setState } from './store';

interface Step { label: string; state: 'run' | 'done' | 'fail'; detail?: string }

const hold = new URLSearchParams(location.search).has('holdSplash');
const PLANNED = 6;

export function Splash() {
  const [steps, setSteps] = useState<Step[]>([]);
  const [done, setDone] = useState(false);
  const [gone, setGone] = useState(false);

  useEffect(() => {
    const run = async (label: string, fn: () => Promise<string | void>) => {
      setSteps((s) => [...s, { label, state: 'run' }]);
      try {
        const detail = (await fn()) || undefined;
        setSteps((s) => s.map((x) => (x.label === label ? { ...x, state: 'done', detail } : x)));
      } catch (e) {
        setSteps((s) => s.map((x) => (x.label === label ? { ...x, state: 'fail', detail: errText(e) } : x)));
      }
    };
    (async () => {
      await run('Starting workstation backend', async () => {
        // A reloaded page must not leave orphaned shells behind.
        await backend.reset();
        const info = await backend.init();
        setState({ info });
        return `${info.hostname} · ${info.arch}`;
      });
      await run('Loading settings and profiles', async () => {
        const [settings, profiles] = await Promise.all([backend.settings(), backend.profiles()]);
        setState({ settings, profiles });
        return `${profiles.length} profiles`;
      });
      await run('Loading connection inventory', async () => {
        const inventory = await backend.connections();
        setState({ inventory });
        return `${inventory.ssh.length} ssh · ${inventory.serial.length} serial`;
      });
      await run('Reading project workspace', async () => {
        const git = await backend.git();
        setState({ git });
        return git ? `branch ${git.branch}` : 'no git repository';
      });
      await run('Sampling local telemetry', async () => {
        await backend.sys();
      });
      // AI detection is optional: start it, never wait for it.
      setSteps((s) => [...s, { label: 'Detecting AI providers', state: 'done' }]);
      backend.aiProviders().then((providers) => setState({ providers })).catch(() => {});
      setDone(true);
      if (!hold) setTimeout(() => setGone(true), 250);
    })();
  }, []);

  if (gone) return null;
  const finished = steps.filter((s) => s.state !== 'run').length;
  const segs = Math.round((finished / PLANNED) * 32);
  return (
    <div className={`splash ${done && !hold ? 'done' : ''}`} onClick={() => done && setGone(true)} role="status" aria-live="polite">
      <div className="splash-art">
        <button className="splash-skip" onClick={() => setGone(true)}>SKIP ▸</button>
        <div className="splash-status">
          {steps.slice(-3).map((s) => (
            <div key={s.label} className={`line ${s.state}`} title={s.detail}>
              {s.label}{s.state === 'fail' ? ` · failed: ${s.detail}` : ''}
            </div>
          ))}
          <div className="splash-bar">
            {Array.from({ length: 32 }, (_, i) => <i key={i} className={i < segs ? 'on' : ''} />)}
          </div>
        </div>
      </div>
    </div>
  );
}
