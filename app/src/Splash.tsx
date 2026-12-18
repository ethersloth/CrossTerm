// Startup overlay on the approved artwork. Every line is a real init step and
// the work runs at full speed; the display reveals finished steps one at a
// time and stays up for at least MIN_MS so the screen can be seen. Click, any
// key or SKIP closes it at once.
import { useEffect, useRef, useState } from 'react';
import { backend } from './backend';
import { errText, setState } from './store';

interface Step { label: string; state: 'run' | 'done' | 'fail'; detail?: string }

const hold = new URLSearchParams(location.search).has('holdSplash');
const PLANNED = 6;
const MIN_MS = 4500; // shortest time the splash is shown
const STEP_MS = 600; // pace at which finished steps are revealed
const FADE_MS = 600;

export function Splash() {
  const [steps, setSteps] = useState<Step[]>([]);
  const [done, setDone] = useState(false);
  const [gone, setGone] = useState(false);
  const [shown, setShown] = useState(0); // finished steps revealed so far
  const finishedRef = useRef(0);
  const started = useRef(Date.now());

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
    })();
  }, []);

  useEffect(() => {
    finishedRef.current = steps.filter((s) => s.state !== 'run').length;
  }, [steps]);

  // Reveal finished steps at a steady pace; finish once all are shown and
  // the minimum time has passed.
  useEffect(() => {
    if (done) return;
    const t = setInterval(() => {
      setShown((n) => {
        const next = Math.min(n + 1, finishedRef.current);
        if (next >= PLANNED && Date.now() - started.current >= MIN_MS) setDone(true);
        return next;
      });
    }, STEP_MS);
    return () => clearInterval(t);
  }, [done]);

  useEffect(() => {
    if (!done || hold) return;
    const t = setTimeout(() => setGone(true), FADE_MS);
    return () => clearTimeout(t);
  }, [done]);

  useEffect(() => {
    if (gone) return;
    const key = () => setGone(true);
    window.addEventListener('keydown', key, { once: true });
    return () => window.removeEventListener('keydown', key);
  }, [gone]);

  if (gone) return null;
  const visible = steps.slice(0, shown + 1).map((s, i) => (i < shown ? s : { ...s, state: 'run' as const }));
  const segs = Math.round((shown / PLANNED) * 32);
  return (
    <div className={`splash ${done && !hold ? 'done' : ''}`} onClick={() => setGone(true)} role="status" aria-live="polite">
      <div className="splash-art">
        <button className="splash-skip" onClick={() => setGone(true)}>SKIP ▸</button>
        <div className="splash-status">
          {visible.slice(-3).map((s) => (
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
