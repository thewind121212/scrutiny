import {Inject, Injectable} from '@angular/core';
import {DOCUMENT} from '@angular/common';
import {HttpClient, HttpParams} from '@angular/common/http';
import {BehaviorSubject, Observable} from 'rxjs';
import {getBasePath} from 'app/app.routing';

export type LofiThemeKey = 'sunset' | 'sakura' | 'matcha' | 'ocean' | 'lavender' | 'lemon' | 'custom';

export interface LofiThemePreset {
    key: LofiThemeKey;
    label: string;
    colors: [string, string, string]; // [primary, secondary, highlight]
}

export interface LofiLocation {
    id: number;
    name: string;
    lat: number;
    lon: number;
    tz: string;
}

export interface LofiState {
    theme: LofiThemeKey;
    custom: string;
    primary: string;
    secondary: string;
    highlight: string;
    synced: boolean;
    syncStatus: 'idle' | 'synced' | 'signed-out' | 'offline';
    user: string;
    authUrl: string;
    homeUrl: string;
    scenesUrl: string;
    scene: string;
    weather: string;
    liveWeatherMode: string;
    isDay: boolean | null;
    location: LofiLocation | null;
    dim: number;
    reducedMotion: boolean;
}

export const LOFI_STORAGE_KEY = 'lofi-disk:theme';

// Exact accent palettes from home-lofi/lib/settings.js
export const LOFI_THEMES: Record<Exclude<LofiThemeKey, 'custom'>, [string, string, string]> = {
    sunset:   ['#ff8a5c', '#e56b6f', '#fce38a'],
    sakura:   ['#ff8fb1', '#d16ba5', '#ffd6e7'],
    matcha:   ['#8fd694', '#4fa37a', '#e3f2c1'],
    ocean:    ['#5cc8ff', '#4f7cff', '#bfe9ff'],
    lavender: ['#b69cff', '#8a6bd1', '#e6dcff'],
    lemon:    ['#ffd166', '#f4a259', '#fff1b8'],
};

export const LOFI_THEME_PRESETS: LofiThemePreset[] = [
    { key: 'sunset',   label: 'Sunset',   colors: LOFI_THEMES.sunset },
    { key: 'sakura',   label: 'Sakura',   colors: LOFI_THEMES.sakura },
    { key: 'matcha',   label: 'Matcha',   colors: LOFI_THEMES.matcha },
    { key: 'ocean',    label: 'Ocean',    colors: LOFI_THEMES.ocean },
    { key: 'lavender', label: 'Lavender', colors: LOFI_THEMES.lavender },
    { key: 'lemon',    label: 'Lemon',    colors: LOFI_THEMES.lemon },
];

// Scenes with day/ variants (mirrors home-lofi/lib/data.js DAY_SCENES)
export const LOFI_DAY_SCENES = new Set([
    'amsterdam', 'bangkok', 'barcelona', 'berlin', 'cairo', 'dubai', 'ha-long',
    'ho-chi-minh-city', 'hong-kong', 'istanbul', 'kyoto', 'lam-vien-square',
    'lisbon', 'london', 'marrakech', 'mexico-city', 'new-delhi', 'new-york',
    'paris', 'prague', 'rio', 'rome', 'seattle', 'seoul', 'singapore',
    'stockholm', 'sydney', 'tokyo', 'venice'
]);

const VALID_WEATHER = new Set(['signature', 'live', 'clear', 'drizzle', 'rain', 'thunderstorm', 'snow', 'leaves']);
const SCENE_ID_RE = /^[a-z0-9-]+$/;
const HEX_RE = /^#[0-9a-f]{6}$/i;

// WMO weather_code -> scene variant (mirrors home-lofi/lib/settings.js sceneWeather)
export function sceneWeatherFromWmo(code: any): string {
    if (!Number.isInteger(code)) {
        return 'clear';
    }
    if (code >= 0 && code <= 3) {
        return 'clear';
    }
    if (code === 45 || code === 48 || (code >= 51 && code <= 57)) {
        return 'drizzle';
    }
    if ((code >= 61 && code <= 67) || (code >= 80 && code <= 82)) {
        return 'rain';
    }
    if ((code >= 71 && code <= 77) || code === 85 || code === 86) {
        return 'snow';
    }
    if (code >= 95 && code <= 99) {
        return 'thunderstorm';
    }
    return 'signature';
}

export function computeCustomTheme(hex: string): [string, string, string] {
    const clean = HEX_RE.test(hex) ? hex.toLowerCase() : '#ff8a5c';
    const mix = (to: number, t: number): string =>
        '#' + [1, 3, 5]
            .map((i) => Math.round(parseInt(clean.slice(i, i + 2), 16) * (1 - t) + to * t).toString(16).padStart(2, '0'))
            .join('');
    return [clean, mix(0, 0.2), mix(255, 0.65)];
}

export function formatSceneName(id: string): string {
    if (!id) {
        return '';
    }
    return id.split('-').map((w) => w ? w[0].toUpperCase() + w.slice(1) : '').join(' ');
}

export function buildDimOverlay(dim: number): string {
    const clamped = Number.isFinite(dim) ? Math.min(100, Math.max(0, Math.round(dim))) : 50;
    const alpha = (p: number): string => (Math.min(100, Math.round((p * clamped) / 50)) / 100).toFixed(2);
    return `linear-gradient(to bottom, rgba(26, 26, 46, ${alpha(75)}), rgba(26, 26, 46, ${alpha(45)}), rgba(26, 26, 46, ${alpha(85)}))`;
}

function hexToRgbTriplet(hex: string): string {
    if (!HEX_RE.test(hex)) {
        return '255, 138, 92';
    }
    const r = parseInt(hex.slice(1, 3), 16);
    const g = parseInt(hex.slice(3, 5), 16);
    const b = parseInt(hex.slice(5, 7), 16);
    return `${r}, ${g}, ${b}`;
}

@Injectable({
    providedIn: 'root'
})
export class LofiThemeService {
    private _state$: BehaviorSubject<LofiState>;
    private _initialized = false;
    private _lastWeatherFetchKey = '';

    constructor(
        private _http: HttpClient,
        @Inject(DOCUMENT) private _document: Document
    ) {
        const saved = this._loadLocal();
        const colors = this._resolveColors(saved.theme, saved.custom);
        const sysReduced = typeof window !== 'undefined' && window.matchMedia
            ? window.matchMedia('(prefers-reduced-motion: reduce)').matches
            : false;

        this._state$ = new BehaviorSubject<LofiState>({
            theme: saved.theme,
            custom: saved.custom,
            primary: colors[0],
            secondary: colors[1],
            highlight: colors[2],
            synced: false,
            syncStatus: 'idle',
            user: '',
            authUrl: '',
            homeUrl: '',
            scenesUrl: saved.scenesUrl,
            scene: saved.scene,
            weather: saved.weather,
            liveWeatherMode: saved.liveWeatherMode,
            isDay: null,
            location: saved.location,
            dim: saved.dim,
            reducedMotion: saved.reducedMotion || sysReduced,
        });
        this._applyCssVars(colors);
    }

    get state$(): Observable<LofiState> {
        return this._state$.asObservable();
    }

    get current(): LofiState {
        return this._state$.value;
    }

    init(): void {
        if (this._initialized) {
            return;
        }
        this._initialized = true;
        this._applyCssVars([this.current.primary, this.current.secondary, this.current.highlight]);
        this.loadConfig();
        this.syncFromHome();

        if (typeof window !== 'undefined') {
            window.addEventListener('focus', () => this.syncFromHome());
            this._document.addEventListener('visibilitychange', () => {
                if (this._document.visibilityState === 'visible') {
                    this.syncFromHome();
                }
            });
        }
    }

    loadConfig(): void {
        this._http.get<{ success: boolean; data?: { auth_url?: string; home_url?: string; scenes_url?: string; user?: string } }>(
            getBasePath() + '/api/lofi/config'
        ).subscribe({
            next: (res) => {
                const d = res?.data || {};
                const scenesUrl = (d.scenes_url || '').replace(/\/$/, '');
                this._patch({
                    authUrl: d.auth_url || '',
                    homeUrl: d.home_url || '',
                    scenesUrl: scenesUrl || this.current.scenesUrl,
                    user: this.current.user || d.user || '',
                });
                this._saveLocalState();
            },
            error: () => {
                // Config is optional
            }
        });
    }

    syncFromHome(): void {
        this._http.get<{ doc?: { v?: Record<string, any> } }>(
            getBasePath() + '/api/lofi/sync',
            { observe: 'response', withCredentials: true }
        ).subscribe({
            next: (resp) => {
                const headerUser = (resp.headers.get('X-Lofi-User') || '').trim();
                const vals = resp.body?.doc?.v || {};
                const remoteTheme = vals['settings.theme'];
                const remoteCustom = vals['settings.custom'];
                const remoteScene = vals['scene'];
                const remoteWeather = vals['settings.weather'];
                const remoteDim = vals['settings.dim'];
                const remoteMotion = vals['settings.motion'];
                const remoteLoc = vals['location'];

                const nextTheme = this._validThemeKey(remoteTheme) ? remoteTheme : this.current.theme;
                const nextCustom = typeof remoteCustom === 'string' && HEX_RE.test(remoteCustom)
                    ? remoteCustom.toLowerCase()
                    : this.current.custom;
                const nextScene = typeof remoteScene === 'string' && SCENE_ID_RE.test(remoteScene)
                    ? remoteScene
                    : this.current.scene;
                const nextWeather = typeof remoteWeather === 'string' && VALID_WEATHER.has(remoteWeather)
                    ? remoteWeather
                    : this.current.weather;
                const nextDim = Number.isFinite(remoteDim)
                    ? Math.min(100, Math.max(0, Math.round(remoteDim)))
                    : this.current.dim;
                const nextLoc = this._parseLocation(remoteLoc) || this.current.location;
                const sysReduced = typeof window !== 'undefined' && window.matchMedia
                    ? window.matchMedia('(prefers-reduced-motion: reduce)').matches
                    : false;
                const nextReduced = remoteMotion === 'reduce' || sysReduced;

                const colors = this._resolveColors(nextTheme, nextCustom);
                this._applyCssVars(colors);
                this._patch({
                    theme: nextTheme,
                    custom: nextCustom,
                    primary: colors[0],
                    secondary: colors[1],
                    highlight: colors[2],
                    scene: nextScene,
                    weather: nextWeather,
                    location: nextLoc,
                    dim: nextDim,
                    reducedMotion: nextReduced,
                    synced: true,
                    syncStatus: 'synced',
                    user: headerUser || this.current.user,
                });
                this._saveLocalState();

                if (nextWeather === 'live' && nextLoc) {
                    this._fetchLiveWeather(nextLoc);
                }
            },
            error: (err) => {
                const status = err?.status;
                if (status === 401 || status === 403) {
                    this._patch({ synced: false, syncStatus: 'signed-out' });
                } else {
                    this._patch({ synced: false, syncStatus: 'offline' });
                }
            }
        });
    }

    setTheme(theme: LofiThemeKey, customHex?: string): void {
        const nextTheme = this._validThemeKey(theme) ? theme : 'sunset';
        const nextCustom = customHex && HEX_RE.test(customHex) ? customHex.toLowerCase() : this.current.custom;
        const colors = this._resolveColors(nextTheme, nextCustom);
        this._applyCssVars(colors);
        this._patch({
            theme: nextTheme,
            custom: nextCustom,
            primary: colors[0],
            secondary: colors[1],
            highlight: colors[2],
            synced: false,
        });
        this._saveLocalState();
    }

    /**
     * Returns ordered fallback base URLs for the current scene (most specific variant -> safe fallbacks).
     * Mirrors home-lofi/lib/settings.js dayVariant + sceneBase, plus fallbacks for weather-only scenes
     * (like ho-chi-minh-city which lives under day/clear/, clear/, rain/, city/ rather than root).
     */
    getSceneCandidates(state: LofiState = this.current): string[] {
        if (!state?.scenesUrl || !state?.scene) {
            return [];
        }
        const url = state.scenesUrl.replace(/\/$/, '');
        const scene = state.scene;
        const nowHour = new Date().getHours();
        const isDay = LOFI_DAY_SCENES.has(scene) && (
            state.isDay !== null ? state.isDay : (nowHour >= 6 && nowHour < 18)
        );

        let mode = 'signature';
        if (state.weather === 'live') {
            mode = state.liveWeatherMode || 'clear';
        } else if (state.weather && state.weather !== 'signature') {
            mode = state.weather;
        }

        const candidates: string[] = [];
        const add = (parts: string[]) => {
            const full = [url, ...parts.filter((p) => p && p !== 'signature'), scene].join('/');
            if (!candidates.includes(full)) {
                candidates.push(full);
            }
        };

        if (isDay && mode !== 'signature') {
            add(['day', mode]);
        }
        if (mode !== 'signature') {
            add([mode]);
        }
        if (isDay) {
            add(['day']);
            add(['day', 'clear']);
        }
        add([]);
        add(['clear']);
        add(['city']);
        return candidates;
    }

    buildSignInUrl(): string {
        const authUrl = this.current.authUrl;
        if (!authUrl || typeof window === 'undefined') {
            return '';
        }
        return `${authUrl}/?rd=${encodeURIComponent(window.location.href)}`;
    }

    private _fetchLiveWeather(loc: LofiLocation): void {
        const key = `${loc.id}:${Math.floor(Date.now() / (10 * 60 * 1000))}`;
        if (key === this._lastWeatherFetchKey) {
            return;
        }
        this._lastWeatherFetchKey = key;

        const params = new HttpParams()
            .set('lat', String(loc.lat))
            .set('lon', String(loc.lon))
            .set('tz', loc.tz)
            .set('id', String(loc.id))
            .set('name', loc.name || '');

        this._http.get<{ code?: number; isDay?: boolean; sunrise?: number; sunset?: number }>(
            getBasePath() + '/api/lofi/weather',
            { params }
        ).subscribe({
            next: (wx) => {
                if (!wx) {
                    return;
                }
                const now = Date.now();
                let isDay: boolean | null = null;
                if (Number.isFinite(wx.sunrise) && Number.isFinite(wx.sunset)) {
                    isDay = now >= wx.sunrise && now < wx.sunset;
                } else if (typeof wx.isDay === 'boolean') {
                    isDay = wx.isDay;
                }
                const liveWeatherMode = sceneWeatherFromWmo(wx.code);
                this._patch({ liveWeatherMode, isDay });
                this._saveLocalState();
            },
            error: () => {
                // Fall back cleanly to clear/signature candidates
            }
        });
    }

    private _parseLocation(v: any): LofiLocation | null {
        if (!v || typeof v !== 'object') {
            return null;
        }
        if (!Number.isFinite(v.lat) || !Number.isFinite(v.lon) || typeof v.tz !== 'string' || !v.tz) {
            return null;
        }
        const id = Number(v.id);
        if (!Number.isFinite(id)) {
            return null;
        }
        return {
            id,
            name: typeof v.name === 'string' ? v.name : '',
            lat: v.lat,
            lon: v.lon,
            tz: v.tz,
        };
    }

    private _validThemeKey(v: any): v is LofiThemeKey {
        return v === 'custom' || Object.prototype.hasOwnProperty.call(LOFI_THEMES, v);
    }

    private _resolveColors(theme: LofiThemeKey, custom: string): [string, string, string] {
        if (theme === 'custom') {
            return computeCustomTheme(custom);
        }
        return LOFI_THEMES[theme] || LOFI_THEMES.sunset;
    }

    private _applyCssVars(colors: [string, string, string]): void {
        const root = this._document?.documentElement;
        if (!root) {
            return;
        }
        root.style.setProperty('--color-lofi-primary', colors[0]);
        root.style.setProperty('--color-lofi-secondary', colors[1]);
        root.style.setProperty('--color-lofi-highlight', colors[2]);
        root.style.setProperty('--color-lofi-primary-rgb', hexToRgbTriplet(colors[0]));
        root.style.setProperty('--color-lofi-secondary-rgb', hexToRgbTriplet(colors[1]));
        root.style.setProperty('--color-lofi-highlight-rgb', hexToRgbTriplet(colors[2]));
    }

    private _loadLocal(): {
        theme: LofiThemeKey;
        custom: string;
        scenesUrl: string;
        scene: string;
        weather: string;
        liveWeatherMode: string;
        location: LofiLocation | null;
        dim: number;
        reducedMotion: boolean;
    } {
        try {
            const raw = localStorage.getItem(LOFI_STORAGE_KEY);
            if (raw) {
                const parsed = JSON.parse(raw);
                return {
                    theme: this._validThemeKey(parsed?.theme) ? parsed.theme : 'sunset',
                    custom: typeof parsed?.custom === 'string' && HEX_RE.test(parsed.custom) ? parsed.custom.toLowerCase() : '#ff8a5c',
                    scenesUrl: typeof parsed?.scenesUrl === 'string' ? parsed.scenesUrl : '',
                    scene: typeof parsed?.scene === 'string' && SCENE_ID_RE.test(parsed.scene) ? parsed.scene : 'london',
                    weather: typeof parsed?.weather === 'string' && VALID_WEATHER.has(parsed.weather) ? parsed.weather : 'signature',
                    liveWeatherMode: typeof parsed?.liveWeatherMode === 'string' ? parsed.liveWeatherMode : 'clear',
                    location: this._parseLocation(parsed?.location),
                    dim: Number.isFinite(parsed?.dim) ? Math.min(100, Math.max(0, Math.round(parsed.dim))) : 50,
                    reducedMotion: parsed?.reducedMotion === true,
                };
            }
        } catch {
            // ignore storage errors
        }
        return {
            theme: 'sunset',
            custom: '#ff8a5c',
            scenesUrl: '',
            scene: 'london',
            weather: 'signature',
            liveWeatherMode: 'clear',
            location: null,
            dim: 50,
            reducedMotion: false,
        };
    }

    private _saveLocalState(): void {
        try {
            const s = this.current;
            localStorage.setItem(LOFI_STORAGE_KEY, JSON.stringify({
                theme: s.theme,
                custom: s.custom,
                scenesUrl: s.scenesUrl,
                scene: s.scene,
                weather: s.weather,
                liveWeatherMode: s.liveWeatherMode,
                location: s.location,
                dim: s.dim,
                reducedMotion: s.reducedMotion,
            }));
        } catch {
            // ignore storage errors
        }
    }

    private _patch(partial: Partial<LofiState>): void {
        this._state$.next({ ...this._state$.value, ...partial });
    }
}
