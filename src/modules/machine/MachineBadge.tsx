import { memo, useEffect, useState } from 'react';

type MachineInfo = { machine: string; role: 'primary' | 'failover' };

const POLL_MS = 15_000;

/**
 * Names the machine that is serving this page. With active/passive failover behind one URL, the badge turns
 * amber on the failover machine so it is obvious which one you are working on. Hidden until the first reading.
 */
function MachineBadge() {
  const [info, setInfo] = useState<MachineInfo | null>(null);
  const [offline, setOffline] = useState(false);

  useEffect(() => {
    let cancelled = false;
    const read = async () => {
      try {
        const response = await fetch('/health', { cache: 'no-store' });
        const body = (await response.json()) as Partial<MachineInfo>;
        if (!cancelled && body.machine) {
          setInfo({ machine: body.machine, role: body.role === 'failover' ? 'failover' : 'primary' });
          setOffline(false);
        }
      } catch {
        if (!cancelled) {
          setOffline(true);
        }
      }
    };
    void read();
    const timer = window.setInterval(read, POLL_MS);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, []);

  useEffect(() => {
    if (!info) {
      return undefined;
    }
    const original = document.title.replace(/^\[[^\]]+\] /, '');
    document.title = info.role === 'failover' ? `[${info.machine}] ${original}` : original;
    return () => {
      document.title = original;
    };
  }, [info]);

  if (!info) {
    return null;
  }

  const failover = info.role === 'failover';
  return (
    <div
      className={`flex items-center gap-2 px-3 py-0.5 text-xs font-medium ${
        failover ? 'bg-amber-500 text-black' : 'bg-emerald-600/15 text-emerald-700 dark:text-emerald-300'
      }`}
      title={failover ? 'Failover machine: the primary is not answering' : 'Primary machine'}
    >
      <span className="inline-block h-2 w-2 rounded-full bg-current" />
      <span>{failover ? `FAILOVER: ${info.machine}` : info.machine}</span>
      {offline && <span className="opacity-70">(reconnecting...)</span>}
    </div>
  );
}

export default memo(MachineBadge);
