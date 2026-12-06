import { Component, ElementRef, HostBinding, OnDestroy, OnInit, ViewChild, ViewEncapsulation } from '@angular/core';
import { ActivatedRoute, Data, Router } from '@angular/router';
import { Subject } from 'rxjs';
import { takeUntil } from 'rxjs/operators';
import { TreoMediaWatcherService } from '@treo/services/media-watcher';
import { TreoNavigationService } from '@treo/components/navigation';
import {
    buildDimOverlay,
    formatSceneName,
    LOFI_THEME_PRESETS,
    LofiState,
    LofiThemeKey,
    LofiThemeService
} from 'app/core/lofi/lofi-theme.service';
import { versionInfo } from 'environments/versions';

@Component({
    selector     : 'material-layout',
    templateUrl  : './material.component.html',
    styleUrls    : ['./material.component.scss'],
    encapsulation: ViewEncapsulation.None
})
export class MaterialLayoutComponent implements OnInit, OnDestroy
{
    appVersion: string;
    data: any;
    isScreenSmall: boolean;
    lofiState: LofiState;
    themePresets = LOFI_THEME_PRESETS;

    sceneCandidates: string[] = [];
    sceneCandidateIdx = 0;
    activeSceneBase = '';
    scenePosterLoaded = false;
    sceneVideoReady = false;
    dimOverlayBg = buildDimOverlay(50);

    @ViewChild('sceneVideo', { static: false })
    sceneVideoRef: ElementRef<HTMLVideoElement>;

    @HostBinding('class.fixed-header')
    fixedHeader: boolean;

    @HostBinding('class.fixed-footer')
    fixedFooter: boolean;

    private _unsubscribeAll: Subject<void>;
    private _lastSceneKey = '';

    constructor(
        private _activatedRoute: ActivatedRoute,
        private _treoMediaWatcherService: TreoMediaWatcherService,
        private _treoNavigationService: TreoNavigationService,
        private _lofiThemeService: LofiThemeService,
        private _router: Router
    )
    {
        this._unsubscribeAll = new Subject();
        this.fixedHeader = false;
        this.fixedFooter = false;
        this.appVersion = versionInfo.version;
        this.lofiState = this._lofiThemeService.current;
        this._syncSceneMedia(this.lofiState);
    }

    get currentYear(): number
    {
        return new Date().getFullYear();
    }

    get themeLabel(): string
    {
        if (!this.lofiState) {
            return 'Sunset';
        }
        if (this.lofiState.theme === 'custom') {
            return 'Custom';
        }
        const match = this.themePresets.find((p) => p.key === this.lofiState.theme);
        return match ? match.label : 'Sunset';
    }

    get sceneDisplayName(): string
    {
        return this.activeSceneBase ? formatSceneName(this.lofiState?.scene || '') : '';
    }

    get signInUrl(): string
    {
        return this._lofiThemeService.buildSignInUrl();
    }

    ngOnInit(): void
    {
        this._activatedRoute.data
            .pipe(takeUntil(this._unsubscribeAll))
            .subscribe((data: Data) => {
                this.data = data.initialData;
            });

        this._treoMediaWatcherService.onMediaChange$
            .pipe(takeUntil(this._unsubscribeAll))
            .subscribe(({matchingAliases}) => {
                this.isScreenSmall = matchingAliases.includes('lt-md');
            });

        this._lofiThemeService.state$
            .pipe(takeUntil(this._unsubscribeAll))
            .subscribe((state) => {
                this.lofiState = state;
                this.dimOverlayBg = buildDimOverlay(state.dim);
                this._syncSceneMedia(state);
            });
    }

    ngOnDestroy(): void
    {
        this._unsubscribeAll.next();
        this._unsubscribeAll.complete();
    }

    selectTheme(key: LofiThemeKey): void
    {
        this._lofiThemeService.setTheme(key);
    }

    onCustomColor(event: Event): void
    {
        const input = event.target as HTMLInputElement;
        if (input?.value) {
            this._lofiThemeService.setTheme('custom', input.value);
        }
    }

    resyncFromHome(): void
    {
        this._lofiThemeService.syncFromHome();
    }

    onScenePosterLoad(): void
    {
        this.scenePosterLoaded = true;
        this._reloadVideoElement();
    }

    onSceneVideoCanPlay(): void
    {
        const vid = this.sceneVideoRef?.nativeElement;
        if (vid && vid.paused) {
            vid.muted = true;
            const p = vid.play();
            if (p && typeof p.catch === 'function') {
                p.catch(() => {});
            }
        }
    }

    onSceneVideoPlaying(): void
    {
        this.sceneVideoReady = true;
    }

    onSceneMediaError(): void
    {
        if (this.sceneCandidateIdx + 1 < this.sceneCandidates.length) {
            this.sceneCandidateIdx++;
            this.activeSceneBase = this.sceneCandidates[this.sceneCandidateIdx];
            this.scenePosterLoaded = false;
            this.sceneVideoReady = false;
            this._reloadVideoElement();
        } else {
            // All variants failed -> gracefully fall back to the night-sky starfield
            this.activeSceneBase = '';
        }
    }

    toggleNavigation(key): void
    {
        const navigation = this._treoNavigationService.getComponent(key);
        if (navigation) {
            navigation.toggle();
        }
    }

    private _syncSceneMedia(state: LofiState): void
    {
        const key = `${state.scenesUrl}|${state.scene}|${state.weather}|${state.liveWeatherMode}|${state.isDay}|${state.reducedMotion}`;
        if (key === this._lastSceneKey) {
            return;
        }
        this._lastSceneKey = key;
        this.sceneCandidates = this._lofiThemeService.getSceneCandidates(state);
        this.sceneCandidateIdx = 0;
        const nextBase = this.sceneCandidates[0] || '';
        if (nextBase !== this.activeSceneBase) {
            this.activeSceneBase = nextBase;
            this.scenePosterLoaded = false;
            this.sceneVideoReady = false;
        }
    }

    private _reloadVideoElement(): void
    {
        setTimeout(() => {
            const vid = this.sceneVideoRef?.nativeElement;
            if (vid) {
                vid.muted = true;
                vid.load();
                const p = vid.play();
                if (p && typeof p.catch === 'function') {
                    p.catch(() => {});
                }
            }
        }, 0);
    }
}
