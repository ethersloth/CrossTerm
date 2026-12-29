// Small stroke icon set drawn for CrossTerm (24x24 grid, currentColor).
import type { SVGProps } from 'react';

const base = (d: React.ReactNode) => (p: SVGProps<SVGSVGElement>) => (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" {...p}>
    {d}
  </svg>
);

export const IconTerminal = base(<><rect x="3" y="4" width="18" height="16" rx="1.5" /><path d="M7 9l3 3-3 3M12.5 15H17" /></>);
export const IconPlay = base(<path d="M7 5l12 7-12 7z" />);
export const IconStop = base(<rect x="6" y="6" width="12" height="12" rx="1" />);
export const IconSplit = base(<><rect x="3" y="4" width="18" height="16" rx="1.5" /><path d="M12 4v16M3 12h9" /></>);
export const IconBranch = base(<><circle cx="6" cy="5" r="2" /><circle cx="6" cy="19" r="2" /><circle cx="18" cy="8" r="2" /><path d="M6 7v10M18 10c0 4-5 4-11 7" /></>);
export const IconGear = base(<><circle cx="12" cy="12" r="3" /><path d="M12 2.8v2.4M12 18.8v2.4M2.8 12h2.4M18.8 12h2.4M5.5 5.5l1.7 1.7M16.8 16.8l1.7 1.7M5.5 18.5l1.7-1.7M16.8 7.2l1.7-1.7" /></>);
export const IconLayout = base(<><rect x="3" y="4" width="18" height="16" rx="1.5" /><path d="M9 4v16M9 14h12" /></>);
export const IconPlus = base(<path d="M12 5v14M5 12h14" />);
export const IconTrash = base(<path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13" />);
export const IconDots = base(<><circle cx="12" cy="5" r="1" /><circle cx="12" cy="12" r="1" /><circle cx="12" cy="19" r="1" /></>);
export const IconSearch = base(<><circle cx="11" cy="11" r="6" /><path d="M20 20l-4.5-4.5" /></>);
export const IconMonitor = base(<><rect x="3" y="4" width="18" height="12" rx="1.5" /><path d="M8 20h8M12 16v4" /></>);
export const IconSerial = base(<><rect x="2.5" y="8" width="19" height="8" rx="4" /><path d="M7 12h.01M10.5 12h.01M14 12h.01M17.5 12h.01" /></>);
export const IconNetwork = base(<><rect x="9" y="3" width="6" height="5" rx="1" /><rect x="3" y="16" width="6" height="5" rx="1" /><rect x="15" y="16" width="6" height="5" rx="1" /><path d="M12 8v4M6 16v-2h12v2" /></>);
export const IconFolder = base(<path d="M3 6.5A1.5 1.5 0 014.5 5H9l2 2h8.5A1.5 1.5 0 0121 8.5v9a1.5 1.5 0 01-1.5 1.5h-15A1.5 1.5 0 013 17.5z" />);
export const IconFile = base(<><path d="M6 3h8l4 4v14H6z" /><path d="M14 3v4h4M9 12h6M9 16h6" /></>);
export const IconSend = base(<path d="M4 12l16-8-6 16-3-7z" />);
export const IconSpark = base(<path d="M12 3l1.8 6.2L20 11l-6.2 1.8L12 19l-1.8-6.2L4 11l6.2-1.8z" />);
export const IconUser = base(<><circle cx="12" cy="8" r="4" /><path d="M4 21c1-4 4-6 8-6s7 2 8 6" /></>);
export const IconCheck = base(<path d="M5 12l5 5 9-10" />);
export const IconPulse = base(<path d="M3 12h4l2-6 4 12 2-6h6" />);
export const IconBars = base(<path d="M5 20v-4M10 20v-8M15 20v-12M20 20V4" />);
export const IconPalette = base(<><path d="M12 3a9 9 0 100 18c1.5 0 2-1 2-2s-1-1.5-1-2.5 1-1.5 2-1.5h2a4 4 0 004-4c0-4.5-4-8-9-8z" /><circle cx="7.5" cy="11" r="1" /><circle cx="10" cy="7" r="1" /><circle cx="15" cy="7" r="1" /></>);
export const IconChevron = base(<path d="M6 9l6 6 6-6" />);
export const IconFileDoc = IconFile;
export const IconKeyboard = base(<><rect x="2.5" y="6" width="19" height="12" rx="1.5" /><path d="M6 10h.01M9.5 10h.01M13 10h.01M16.5 10h.01M6 14h.01M18 14h.01M9 14h6" /></>);
export const IconKeyboardOff = base(<><rect x="2.5" y="6" width="19" height="12" rx="1.5" /><path d="M6 10h.01M9.5 10h.01M13 10h.01M9 14h6M3 3l18 18" /></>);
export const IconDownload = base(<path d="M12 4v11M7 10l5 5 5-5M5 20h14" />);
export const IconUpload = base(<path d="M12 15V4M7 9l5-5 5 5M5 20h14" />);
export const IconTransfer = base(<path d="M8 4v14M4 14l4 4 4-4M16 20V6M12 10l4-4 4 4" />);
export const IconPin = base(<path d="M9 4h6l-1 6 3 3H7l3-3zM12 13v7" />);
