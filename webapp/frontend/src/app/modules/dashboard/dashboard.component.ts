import {
    AfterViewInit,
    ChangeDetectionStrategy,
    ChangeDetectorRef,
    Component,
    OnDestroy,
    OnInit,
    ViewChild,
    ViewEncapsulation
} from '@angular/core';
import {of, Subject, timer} from 'rxjs';
import {catchError, filter, switchMap, takeUntil} from 'rxjs/operators';
import {ApexOptions, ChartComponent} from 'ng-apexcharts';
import {DashboardService} from 'app/modules/dashboard/dashboard.service';
import {MatDialog} from '@angular/material/dialog';
import {DashboardSettingsComponent} from 'app/layout/common/dashboard-settings/dashboard-settings.component';
import {AppConfig, normalizeTemperatureDuration} from 'app/core/config/app.config';
import {ScrutinyConfigService} from 'app/core/config/scrutiny-config.service';
import {LofiState, LofiThemeService} from 'app/core/lofi/lofi-theme.service';
import {Router} from '@angular/router';
import {TemperaturePipe} from 'app/shared/temperature.pipe';
import {TransferRatePipe} from 'app/shared/transfer-rate.pipe';
import {DeviceTitlePipe} from 'app/shared/device-title.pipe';
import {DeviceSummaryModel} from 'app/core/models/device-summary-model';
import {DeviceIOModel} from 'app/core/models/disk-io-model';

@Component({
    selector       : 'example',
    templateUrl    : './dashboard.component.html',
    styleUrls      : ['./dashboard.component.scss'],
    encapsulation  : ViewEncapsulation.None,
    changeDetection: ChangeDetectionStrategy.OnPush
})
export class DashboardComponent implements OnInit, AfterViewInit, OnDestroy
{
    summaryData: { [key: string]: DeviceSummaryModel };
    ioData: { [key: string]: DeviceIOModel } = {};
    selectedIOKey = '';
    hostGroups: { [hostId: string]: string[] } = {}
    temperatureOptions: ApexOptions;
    ioChartOptions: ApexOptions;
    liveIOPaused = false;
    tempDurationKey = 'week'
    config: AppConfig;
    lofiState: LofiState;
    showArchived: boolean;

    // Private
    private _unsubscribeAll: Subject<void>;
    @ViewChild('tempChart', { static: false }) tempChart: ChartComponent;
    @ViewChild('ioChart', { static: false }) ioChart: ChartComponent;

    /**
     * Constructor
     *
     * @param {DashboardService} _dashboardService
     * @param {ScrutinyConfigService} _configService
     * @param {MatDialog} dialog
     * @param {Router} router
     * @param {ChangeDetectorRef} _cdr
     */
    constructor(
        private _dashboardService: DashboardService,
        private _configService: ScrutinyConfigService,
        private _lofiThemeService: LofiThemeService,
        public dialog: MatDialog,
        private router: Router,
        private _cdr: ChangeDetectorRef,
    )
    {
        // Set the private defaults
        this._unsubscribeAll = new Subject();
        this.lofiState = this._lofiThemeService.current;
    }

    // -----------------------------------------------------------------------------------------------------
    // @ Lifecycle hooks
    // -----------------------------------------------------------------------------------------------------

    /**
     * On init
     */
    ngOnInit(): void
    {

        // Subscribe to config changes
        this._configService.config$
            .pipe(takeUntil(this._unsubscribeAll))
            .subscribe((config: AppConfig) => {

                // check if the old config and the new config do not match.
                const oldConfig = JSON.stringify(this.config)
                const newConfig = JSON.stringify(config)

                if(oldConfig !== newConfig){
                    console.log(`Configuration updated: ${newConfig} vs ${oldConfig}`)
                    // Store the config
                    this.config = config;

                    if(oldConfig){
                        console.log('reloading component...')
                        this.refreshComponent()
                    } else {
                        // not on reload: if it fails, the label must keep matching the chart
                        this.tempDurationKey = normalizeTemperatureDuration(config.dashboard_temperature_duration);
                    }
                }
            });

        // Get the data
        this._dashboardService.data$
            .pipe(takeUntil(this._unsubscribeAll))
            .subscribe((data) => {

                // Store the data
                this.summaryData = data;

                // generate group data.
                for (const scrutiny_uuid in this.summaryData) {
                    const hostid = this.summaryData[scrutiny_uuid].device.host_id
                    const hostDeviceList = this.hostGroups[hostid] || []
                    hostDeviceList.push(scrutiny_uuid)
                    this.hostGroups[hostid] = hostDeviceList
                }
                console.log(this.hostGroups)

                // Prepare the chart data
                this._prepareChartData();
                this._updateIOChart();
                this._cdr.markForCheck();
            });

        // Subscribe to home-lofi accent color changes
        this._lofiThemeService.state$
            .pipe(takeUntil(this._unsubscribeAll))
            .subscribe((state) => {
                const changed = !this.lofiState || this.lofiState.primary !== state.primary || this.lofiState.highlight !== state.highlight;
                this.lofiState = state;
                if (changed && this.summaryData) {
                    this._prepareChartData();
                    this.ioChartOptions = null;
                    this._updateIOChart();
                    this._cdr.markForCheck();
                }
            });

        // Poll live disk I/O every 2 seconds
        timer(0, 2000)
            .pipe(
                filter(() => !this.liveIOPaused),
                switchMap(() => this._dashboardService.getSummaryIOData().pipe(catchError(() => of({})))),
                takeUntil(this._unsubscribeAll)
            )
            .subscribe((ioMap) => {
                this.ioData = ioMap || {};
                this._updateIOChart();
                this._cdr.markForCheck();
            });
    }

    /**
     * After view init
     */
    ngAfterViewInit(): void
    {}

    /**
     * On destroy
     */
    ngOnDestroy(): void
    {
        // Unsubscribe from all subscriptions
        this._unsubscribeAll.next();
        this._unsubscribeAll.complete();
    }

    // -----------------------------------------------------------------------------------------------------
    // @ Private methods
    // -----------------------------------------------------------------------------------------------------
    private refreshComponent(): void {

        const currentUrl = this.router.url;
        this.router.routeReuseStrategy.shouldReuseRoute = () => false;
        this.router.onSameUrlNavigation = 'reload';
        this.router.navigate([currentUrl]);
    }

    private _deviceDataTemperatureSeries(): any[] {
        const deviceTemperatureSeries = []

        console.log('DEVICE DATA SUMMARY', this.summaryData)

        for (const scrutiny_uuid in this.summaryData) {
            const deviceSummary = this.summaryData[scrutiny_uuid]
            if (!deviceSummary.temp_history) {
                continue
            }

            const deviceName = this._shortDeviceLabel(deviceSummary);

            const deviceSeriesMetadata = {
                name: deviceName,
                data: []
            }

            for(const tempHistory of deviceSummary.temp_history){
                const newDate = new Date(tempHistory.date);
                let temperature;
                switch (this.config.temperature_unit) {
                    case 'celsius':
                        temperature = tempHistory.temp;
                        break
                    case 'fahrenheit':
                        temperature = TemperaturePipe.celsiusToFahrenheit(tempHistory.temp)
                        break
                }
                deviceSeriesMetadata.data.push({
                    x: newDate,
                    y: temperature
                })
            }
            deviceTemperatureSeries.push(deviceSeriesMetadata)
        }
        return deviceTemperatureSeries
    }
    /**
     * Prepare the chart data from the data
     *
     * @private
     */
    private _prepareChartData(): void
    {
        // Account balance
        this.temperatureOptions = {
            chart  : {
                animations: {
                    speed           : 400,
                    animateGradually: {
                        enabled: false
                    }
                },
                fontFamily: 'Space Mono, monospace',
                foreColor : '#b4b4cc',
                width     : '100%',
                height    : '100%',
                type      : 'area',
                toolbar   : {
                    show: false
                },
                zoom      : {
                    enabled: false
                }
            },
            dataLabels: {
                enabled: false
            },
            grid   : {
                borderColor    : 'rgba(255, 255, 255, 0.07)',
                strokeDashArray: 4,
                padding        : {
                    left  : 8,
                    right : 12,
                    top   : 0,
                    bottom: 0
                }
            },
            legend : {
                show    : true,
                position: 'top',
                horizontalAlign: 'right',
                fontSize: '12px',
                labels  : {
                    colors: '#e2e2f0'
                }
            },
            colors : [
                this.lofiState?.primary || '#ff8a5c',
                this.lofiState?.highlight || '#fce38a',
                '#5eead4',
                this.lofiState?.secondary || '#e56b6f',
                '#b69cff',
                '#5cc8ff'
            ],
            fill   : {
                opacity: 0.22,
                type   : 'gradient',
                gradient: {
                    shadeIntensity: 1,
                    opacityFrom   : 0.35,
                    opacityTo     : 0.04,
                    stops         : [0, 100]
                }
            },
            series : this._deviceDataTemperatureSeries(),
            stroke : {
                curve: this.config.line_stroke,
                width: 2
            },
            tooltip: {
                theme: 'dark',
                shared: true,
                intersect: false,
                x    : {
                    format: 'MMM dd, HH:mm'
                },
                y    : {
                    formatter: (value) => {
                        return value != null
                            ? TemperaturePipe.formatTemperature(value, this.config.temperature_unit, true) as string
                            : '--';
                    }
                }
            },
            xaxis: {
                type: 'datetime',
                axisBorder: { show: false },
                axisTicks : { show: false },
                labels: {
                    datetimeUTC: false,
                    style: { colors: '#9e9eb8', fontSize: '11px' }
                }
            },
            yaxis: {
                labels: {
                    style: { colors: '#9e9eb8', fontSize: '11px' },
                    formatter: (value) => {
                        return value != null
                            ? TemperaturePipe.formatTemperature(Math.round(value), this.config.temperature_unit, true) as string
                            : '';
                    }
                }
            }
        };
    }

    private _shortDeviceLabel(deviceSummary: DeviceSummaryModel): string {
        const d = deviceSummary?.device;
        if (!d) {
            return 'Drive';
        }
        const hostPrefix = d.host_id ? `${d.host_id} · ` : '';
        if (d.friendly_name) {
            return `${hostPrefix}${d.friendly_name}`;
        }
        const dev = d.device_name || 'disk';
        const proto = d.device_protocol ? ` (${d.device_protocol})` : '';
        return `${hostPrefix}${dev}${proto}`;
    }

    ioDeviceTabs(): { key: string; label: string; sub: string; active: boolean }[] {
        if (!this.summaryData) {
            return [];
        }
        const tabs: { key: string; label: string; sub: string; active: boolean }[] = [];
        for (const uuid of Object.keys(this.summaryData)) {
            const summary = this.summaryData[uuid];
            const devIO = this.ioData[uuid];
            if (!summary || !this.isDeviceVisible(summary) || !devIO?.online || !devIO?.history?.length) {
                continue;
            }
            const cur = devIO.current;
            const totalBps = (cur?.read_bytes_per_sec || 0) + (cur?.write_bytes_per_sec || 0);
            tabs.push({
                key: uuid,
                label: this._shortDeviceLabel(summary),
                sub: TransferRatePipe.formatRate(totalBps, this.config?.file_size_si_units ?? true, 1),
                active: totalBps > 0
            });
        }
        tabs.sort((a, b) => a.label.localeCompare(b.label));
        return tabs;
    }

    selectIOKey(key: string): void {
        if (this.selectedIOKey === key) {
            return;
        }
        this.selectedIOKey = key;
        this._updateIOChart();
        this._cdr.markForCheck();
    }

    selectedIOCurrent(): { read: number; write: number; readIops: number; writeIops: number; util: number } | null {
        const tabs = this.ioDeviceTabs();
        if (!tabs.length) {
            return null;
        }
        this._ensureSelectedIOKey(tabs);
        if (this.selectedIOKey === 'all') {
            let read = 0, write = 0, readIops = 0, writeIops = 0, util = 0;
            for (const t of tabs) {
                const c = this.ioData[t.key]?.current;
                if (!c) { continue; }
                read += c.read_bytes_per_sec || 0;
                write += c.write_bytes_per_sec || 0;
                readIops += c.read_iops || 0;
                writeIops += c.write_iops || 0;
                if ((c.utilization_pct || 0) > util) { util = c.utilization_pct || 0; }
            }
            return { read, write, readIops, writeIops, util };
        }
        const c = this.ioData[this.selectedIOKey]?.current;
        if (!c) {
            return null;
        }
        return {
            read: c.read_bytes_per_sec || 0,
            write: c.write_bytes_per_sec || 0,
            readIops: c.read_iops || 0,
            writeIops: c.write_iops || 0,
            util: c.utilization_pct || 0,
        };
    }

    private _ensureSelectedIOKey(tabs: { key: string; active: boolean }[]): void {
        if (this.selectedIOKey === 'all') {
            return;
        }
        if (this.selectedIOKey && tabs.some(t => t.key === this.selectedIOKey)) {
            return;
        }
        const preferred = tabs.find(t => t.active) || tabs[0];
        this.selectedIOKey = preferred ? preferred.key : '';
    }

    private _deviceDataIOSeries(): any[] {
        const tabs = this.ioDeviceTabs();
        if (!tabs.length) {
            return [];
        }
        this._ensureSelectedIOKey(tabs);

        if (this.selectedIOKey === 'all') {
            const histories = tabs
                .map(t => this.ioData[t.key]?.history || [])
                .filter(h => h.length > 0);
            if (!histories.length) {
                return [];
            }
            const minLen = Math.min(...histories.map(h => h.length));
            const readPoints = [];
            const writePoints = [];
            for (let i = 0; i < minLen; i++) {
                let rSum = 0;
                let wSum = 0;
                const ts = new Date(histories[0][histories[0].length - minLen + i].timestamp);
                for (const h of histories) {
                    const s = h[h.length - minLen + i];
                    rSum += s.read_bytes_per_sec || 0;
                    wSum += s.write_bytes_per_sec || 0;
                }
                readPoints.push({ x: ts, y: Math.round(rSum) });
                writePoints.push({ x: ts, y: Math.round(wSum) });
            }
            return [
                { name: 'Read', data: readPoints },
                { name: 'Write', data: writePoints }
            ];
        }

        const devIO = this.ioData[this.selectedIOKey];
        if (!devIO?.history?.length) {
            return [];
        }
        return [
            {
                name: 'Read',
                data: devIO.history.map(s => ({ x: new Date(s.timestamp), y: s.read_bytes_per_sec }))
            },
            {
                name: 'Write',
                data: devIO.history.map(s => ({ x: new Date(s.timestamp), y: s.write_bytes_per_sec }))
            }
        ];
    }

    private _updateIOChart(): void {
        const series = this._deviceDataIOSeries();
        if (!series.length) {
            return;
        }
        if (this.ioChart && this.ioChartOptions) {
            this.ioChart.updateSeries(series, false);
            return;
        }
        this.ioChartOptions = {
            chart: {
                animations: {
                    enabled: false
                },
                fontFamily: 'Space Mono, monospace',
                foreColor: '#b4b4cc',
                width: '100%',
                height: '100%',
                type: 'area',
                toolbar: {
                    show: false
                },
                zoom: {
                    enabled: false
                }
            },
            dataLabels: {
                enabled: false
            },
            grid: {
                borderColor: 'rgba(255, 255, 255, 0.07)',
                strokeDashArray: 4,
                padding: {
                    left: 8,
                    right: 12,
                    top: 0,
                    bottom: 0
                }
            },
            legend: {
                show: true,
                position: 'top',
                horizontalAlign: 'right',
                fontSize: '12px',
                labels: {
                    colors: '#e2e2f0'
                }
            },
            colors: [
                this.lofiState?.highlight || '#fce38a',
                this.lofiState?.primary || '#ff8a5c'
            ],
            fill: {
                opacity: 0.25,
                type: 'gradient',
                gradient: {
                    shadeIntensity: 1,
                    opacityFrom: 0.38,
                    opacityTo: 0.04,
                    stops: [0, 100]
                }
            },
            series: series,
            stroke: {
                curve: 'smooth',
                width: 2.2
            },
            tooltip: {
                theme: 'dark',
                shared: true,
                intersect: false,
                x: {
                    format: 'HH:mm:ss'
                },
                y: {
                    formatter: (value) => {
                        return TransferRatePipe.formatRate(value, this.config?.file_size_si_units ?? true);
                    }
                }
            },
            xaxis: {
                type: 'datetime',
                axisBorder: { show: false },
                axisTicks: { show: false },
                labels: {
                    datetimeUTC: false,
                    format: 'HH:mm:ss',
                    style: { colors: '#9e9eb8', fontSize: '11px' }
                }
            },
            yaxis: {
                min: 0,
                labels: {
                    style: { colors: '#9e9eb8', fontSize: '11px' },
                    formatter: (value) => TransferRatePipe.formatRate(value, this.config?.file_size_si_units ?? true, 1)
                }
            }
        };
    }

    toggleLiveIO(): void {
        this.liveIOPaused = !this.liveIOPaused;
        this._cdr.markForCheck();
    }

    hasIOData(): boolean {
        return Object.keys(this.ioData).some(k => this.ioData[k]?.online && this.ioData[k]?.history?.length > 0);
    }

    // -----------------------------------------------------------------------------------------------------
    // @ Public methods
    // -----------------------------------------------------------------------------------------------------

    deviceSummariesForHostGroup(hostGroupScrutinyUUIDs: string[]): DeviceSummaryModel[] {
        const deviceSummaries: DeviceSummaryModel[] = []
        for (const scrutiny_uuid of hostGroupScrutinyUUIDs) {
            if (this.summaryData[scrutiny_uuid]) {
                deviceSummaries.push(this.summaryData[scrutiny_uuid])
            }
        }
        return deviceSummaries
    }

    isDeviceVisible(deviceSummary: DeviceSummaryModel): boolean {
        return this.showArchived || !deviceSummary.device.archived
    }

    hostGroupHasVisibleDevices(hostGroupScrutinyUUIDs: string[]): boolean {
        return this.deviceSummariesForHostGroup(hostGroupScrutinyUUIDs).some(deviceSummary => this.isDeviceVisible(deviceSummary))
    }

    openDialog(): void {
        const dialogRef = this.dialog.open(DashboardSettingsComponent, {width: '600px',});

        dialogRef.afterClosed().subscribe(result => {
            console.log(`Dialog result: ${result}`);
        });
    }

    onDeviceDeleted(scrutiny_uuid: string): void {
        delete this.summaryData[scrutiny_uuid] // remove the device from the summary list.
    }

    onDeviceArchived(scrutiny_uuid: string): void {
        this.summaryData[scrutiny_uuid].device.archived = true;
    }

    onDeviceUnarchived(scrutiny_uuid: string): void {
        this.summaryData[scrutiny_uuid].device.archived = false;
    }

    /*
    DURATION_KEY_DAY    = "day"
    DURATION_KEY_WEEK    = "week"
    DURATION_KEY_MONTH   = "month"
    DURATION_KEY_YEAR    = "year"
    DURATION_KEY_FOREVER = "forever"
     */

    changeSummaryTempDuration(durationKey: string): void {
        this.tempDurationKey = durationKey

        this._dashboardService.getSummaryTempData(durationKey)
            .subscribe((tempHistoryData) => {

                // given a list of device temp history, override the data in the "summary" object.
                for (const scrutiny_uuid in this.summaryData) {
                    // console.log(`Updating ${scrutiny_uuid}, length: ${this.data.data.summary[scrutiny_uuid].temp_history.length}`)
                    this.summaryData[scrutiny_uuid].temp_history = tempHistoryData[scrutiny_uuid] || []
                }

                // Prepare the chart series data
                this.tempChart.updateSeries(this._deviceDataTemperatureSeries())
            });
    }

    /**
     * Track by function for ngFor loops
     *
     * @param index
     * @param item
     */
    trackByFn(index: number, item: any): any
    {
        return item.id || index;
    }

}
