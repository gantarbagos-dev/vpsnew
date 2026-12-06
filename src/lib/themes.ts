import type { UiThemeId } from '../types';

export interface UiThemeTokens {
  id: UiThemeId;
  label: string;
  isDark: boolean;
  pageBg: string;
  cardBg: string;
  cardBorder: string;
  inputBg: string;
  inputBorder: string;
  textPrimary: string;
  textMuted: string;
  tabBarBg: string;
  tabInactive: string;
  limeBtn: string;
  coralBtn: string;
  emeraldBtn: string;
  darkBtn: string;
}

export const UI_THEMES: Record<UiThemeId, UiThemeTokens> = {
  midnight: {
    id: 'midnight',
    label: 'Midnight — Gelap',
    isDark: true,
    pageBg: 'bg-[#070B13] text-slate-100',
    cardBg: 'bg-[#0D1320]',
    cardBorder: 'border-[#1B2437]',
    inputBg: 'bg-[#090E18]',
    inputBorder: 'border-[#1E2A40]',
    textPrimary: 'text-slate-100',
    textMuted: 'text-slate-400',
    tabBarBg: 'bg-[#0D1320] border-[#1B2437]',
    tabInactive: 'text-slate-300 hover:text-white',
    limeBtn: 'bg-[#D6F943] text-[#090D16] hover:bg-[#c9ed36]',
    coralBtn: 'bg-[#F04461] text-white hover:bg-[#e13855]',
    emeraldBtn: 'bg-[#10B981] text-[#052419] hover:bg-[#0ea472]',
    darkBtn: 'bg-[#131C2E] text-slate-100 border border-[#23304A] hover:bg-[#19243B]',
  },
  obsidian: {
    id: 'obsidian',
    label: 'Obsidian — Hitam Pekat',
    isDark: true,
    pageBg: 'bg-[#040507] text-zinc-100',
    cardBg: 'bg-[#0B0D12]',
    cardBorder: 'border-zinc-800/90',
    inputBg: 'bg-[#06080B]',
    inputBorder: 'border-zinc-800',
    textPrimary: 'text-zinc-100',
    textMuted: 'text-zinc-400',
    tabBarBg: 'bg-[#0B0D12] border-zinc-800',
    tabInactive: 'text-zinc-300 hover:text-white',
    limeBtn: 'bg-[#D6F943] text-zinc-950 hover:bg-[#c9ed36]',
    coralBtn: 'bg-[#F04461] text-white hover:bg-[#e13855]',
    emeraldBtn: 'bg-[#10B981] text-zinc-950 hover:bg-[#0ea472]',
    darkBtn: 'bg-zinc-900 text-zinc-100 border border-zinc-800 hover:bg-zinc-800',
  },
  slate: {
    id: 'slate',
    label: 'Slate — Abu Gelap',
    isDark: true,
    pageBg: 'bg-[#111622] text-slate-100',
    cardBg: 'bg-[#182030]',
    cardBorder: 'border-slate-700/80',
    inputBg: 'bg-[#111724]',
    inputBorder: 'border-slate-700',
    textPrimary: 'text-slate-100',
    textMuted: 'text-slate-300',
    tabBarBg: 'bg-[#182030] border-slate-700/80',
    tabInactive: 'text-slate-300 hover:text-white',
    limeBtn: 'bg-[#D6F943] text-slate-950 hover:bg-[#c9ed36]',
    coralBtn: 'bg-[#F04461] text-white hover:bg-[#e13855]',
    emeraldBtn: 'bg-[#10B981] text-slate-950 hover:bg-[#0ea472]',
    darkBtn: 'bg-slate-800 text-slate-100 border border-slate-700 hover:bg-slate-700',
  },
  daylight: {
    id: 'daylight',
    label: 'Daylight — Terang',
    isDark: false,
    pageBg: 'bg-[#F1F5F9] text-slate-900',
    cardBg: 'bg-white',
    cardBorder: 'border-slate-200',
    inputBg: 'bg-slate-50',
    inputBorder: 'border-slate-300',
    textPrimary: 'text-slate-900',
    textMuted: 'text-slate-500',
    tabBarBg: 'bg-white border-slate-200',
    tabInactive: 'text-slate-600 hover:text-slate-900',
    limeBtn: 'bg-[#BFE81E] text-slate-950 hover:bg-[#b1db15]',
    coralBtn: 'bg-[#E11D48] text-white hover:bg-[#be123c]',
    emeraldBtn: 'bg-[#059669] text-white hover:bg-[#047857]',
    darkBtn: 'bg-slate-100 text-slate-800 border border-slate-300 hover:bg-slate-200',
  },
};
