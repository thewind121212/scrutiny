import { Component, HostBinding, OnDestroy, OnInit, ViewEncapsulation } from '@angular/core';
import { ActivatedRoute, Data, Router } from '@angular/router';
import { Subject } from 'rxjs';
import { takeUntil } from 'rxjs/operators';
import { TreoMediaWatcherService } from '@treo/services/media-watcher';
import { TreoNavigationService } from '@treo/components/navigation';
import { LOFI_THEME_PRESETS, LofiState, LofiThemeKey, LofiThemeService } from 'app/core/lofi/lofi-theme.service';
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

    @HostBinding('class.fixed-header')
    fixedHeader: boolean;

    @HostBinding('class.fixed-footer')
    fixedFooter: boolean;

    private _unsubscribeAll: Subject<void>;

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

    toggleNavigation(key): void
    {
        const navigation = this._treoNavigationService.getComponent(key);
        if (navigation) {
            navigation.toggle();
        }
    }
}
