import humanizeDuration from 'humanize-duration';
import {AfterViewInit, Component, Inject, LOCALE_ID, OnDestroy, OnInit, ViewChild} from '@angular/core';
import {ApexOptions, ChartComponent} from 'ng-apexcharts';
import {AppConfig} from 'app/core/config/app.config';
import {DetailService} from './detail.service';
import {DetailSettingsComponent} from 'app/layout/common/detail-settings/detail-settings.component';
import {MatDialog} from '@angular/material/dialog';
import {MatSort} from '@angular/material/sort';
import {MatTableDataSource} from '@angular/material/table';
import {of, Subject, timer} from 'rxjs';
import {ScrutinyConfigService} from 'app/core/config/scrutiny-config.service';
import {LofiState, LofiThemeService} from 'app/core/lofi/lofi-theme.service';
import {animate, state, style, transition, trigger} from '@angular/animations';
import {formatDate} from '@angular/common';
import {catchError, filter, switchMap, takeUntil} from 'rxjs/operators';
import {DeviceModel} from 'app/core/models/device-model';
import {DeviceIOModel} from 'app/core/models/disk-io-model';
import {SmartModel} from 'app/core/models/measurements/smart-model';
import {SmartAttributeModel} from 'app/core/models/measurements/smart-attribute-model';
import {AttributeMetadataModel} from 'app/core/models/thresholds/attribute-metadata-model';
import {DeviceStatusPipe, deviceStatusFailureBits} from 'app/shared/device-status.pipe';
import {TransferRatePipe} from 'app/shared/transfer-rate.pipe';

// from Constants.go - these must match
const AttributeStatusPassed = 0
const AttributeStatusFailedSmart = 1
const AttributeStatusWarningScrutiny = 2
const AttributeStatusFailedScrutiny = 4
const AttributeStatusPassedOverride = 8


@Component({
    selector: 'detail',
    templateUrl: './detail.component.html',
    styleUrls: ['./detail.component.scss'],
    animations: [
        trigger('detailExpand', [
            state('collapsed', style({height: '0px', minHeight: '0'})),
            state('expanded', style({height: '*'})),
            transition('expanded <=> collapsed', animate('225ms cubic-bezier(0.4, 0.0, 0.2, 1)')),
        ]),
    ],
})

export class DetailComponent implements OnInit, AfterViewInit, OnDestroy {

    /**
     * Constructor
     *
     * @param {DetailService} _detailService
     * @param {MatDialog} dialog
     * @param {ScrutinyConfigService} _configService
     * @param {string} locale
     */
    constructor(
        private _detailService: DetailService,
        public dialog: MatDialog,
        private _configService: ScrutinyConfigService,
        private _lofiThemeService: LofiThemeService,
        @Inject(LOCALE_ID) public locale: string
    ) {
        // Set the private defaults
        this._unsubscribeAll = new Subject();
        this.lofiState = this._lofiThemeService.current;

        // Set the defaults
        this.smartAttributeDataSource = new MatTableDataSource();
        // this.recentTransactionsTableColumns = ['status', 'id', 'name', 'value', 'worst', 'thresh'];
        this.smartAttributeTableColumns = ['status', 'id', 'name', 'value', 'worst', 'thresh', 'ideal', 'failure', 'history'];

        this.systemPrefersDark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;

    }

    config: AppConfig;
    lofiState: LofiState;

    onlyCritical = true;
    // data: any;
    expandedAttribute: SmartAttributeModel | null;

    metadata: { [p: string]: AttributeMetadataModel } | { [p: number]: AttributeMetadataModel };
    device: DeviceModel;
    deviceIO: DeviceIOModel | null = null;
    ioChartOptions: ApexOptions;
    liveIOPaused = false;
    // tslint:disable-next-line:variable-name
    smart_results: SmartModel[];

    commonSparklineOptions: Partial<ApexOptions>;
    smartAttributeDataSource: MatTableDataSource<SmartAttributeModel>;
    smartAttributeTableColumns: string[];

    @ViewChild('smartAttributeTable', {read: MatSort})
    smartAttributeTableMatSort: MatSort;

    @ViewChild('deviceIOChart', {static: false})
    deviceIOChart: ChartComponent;

    // Private
    private _unsubscribeAll: Subject<void>;
    private _ioStop$: Subject<void> = new Subject();
    private systemPrefersDark: boolean;

    readonly humanizeDuration = humanizeDuration;

    deviceStatusForModelWithThreshold = DeviceStatusPipe.deviceStatusForModelWithThreshold
    deviceStatusFailureBits = deviceStatusFailureBits
    // -----------------------------------------------------------------------------------------------------
    // @ Lifecycle hooks
    // -----------------------------------------------------------------------------------------------------

    /**
     * On init
     */
    ngOnInit(): void {
        // Subscribe to config changes
        this._configService.config$
            .pipe(takeUntil(this._unsubscribeAll))
            .subscribe((config: AppConfig) => {

                this.config = config;
            });

        // Subscribe to home-lofi theme updates
        this._lofiThemeService.state$
            .pipe(takeUntil(this._unsubscribeAll))
            .subscribe((state) => {
                const changed = !this.lofiState || this.lofiState.primary !== state.primary || this.lofiState.highlight !== state.highlight;
                this.lofiState = state;
                if (changed && this.deviceIO) {
                    this.ioChartOptions = null;
                    this._updateDeviceIOChart();
                }
            });

        // Get the data
        this._detailService.data$
            .pipe(takeUntil(this._unsubscribeAll))
            .subscribe((respWrapper) => {

                // Store the data
                // this.data = data;
                this.device = respWrapper.data.device;
                this.smart_results = respWrapper.data.smart_results
                this.metadata = respWrapper.metadata;


                // Store the table data
                this.smartAttributeDataSource.data = this._generateSmartAttributeTableDataSource(this.smart_results);

                // Prepare the chart data
                this._prepareChartData();

                // Start polling live disk I/O for this device
                this._startDeviceIOPolling(this.device?.scrutiny_uuid);
            });
    }

    /**
     * After view init
     */
    ngAfterViewInit(): void {
        // The matColumnDef ids in the template (id, name, ideal, failure, ...) don't
        // line up with the field names on SmartAttributeModel (attribute_id,
        // failure_rate, ...) and several visible columns are derived through
        // getters that pull from `metadata`. MatSort's default accessor falls back
        // to a plain `row[columnId]` lookup, which silently returns undefined for
        // those columns and disables sorting for them. Closes #656.
        this.smartAttributeDataSource.sortingDataAccessor = (
            attribute: SmartAttributeModel,
            sortHeaderId: string,
        ): string | number => {
            switch (sortHeaderId) {
                case 'id':
                    // attribute_id is typed `number | string`; coerce to number so
                    // numeric IDs sort numerically rather than lexicographically.
                    return Number(attribute.attribute_id);
                case 'name':
                    return this.getAttributeName(attribute);
                case 'value':
                    return this.getAttributeValue(attribute);
                case 'worst': {
                    const worst = this.getAttributeWorst(attribute);
                    return typeof worst === 'number' ? worst : '';
                }
                case 'thresh': {
                    const thresh = this.getAttributeThreshold(attribute);
                    return typeof thresh === 'number' ? thresh : '';
                }
                case 'ideal':
                    return this.getAttributeIdeal(attribute) ?? '';
                case 'failure':
                    return attribute.failure_rate ?? 0;
                // `status` is read straight off the model (number); `history` is a
                // sparkline with no meaningful scalar to sort against, but exposing
                // the latest observed value still gives users a deterministic order.
                case 'history':
                    return this.getAttributeValue(attribute);
                default:
                    return (attribute as Record<string, any>)[sortHeaderId];
            }
        };
        this.smartAttributeDataSource.sort = this.smartAttributeTableMatSort;
    }

    /**
     * On destroy
     */
    ngOnDestroy(): void {
        // Unsubscribe from all subscriptions
        this._ioStop$.next();
        this._ioStop$.complete();
        this._unsubscribeAll.next();
        this._unsubscribeAll.complete();
    }

    // -----------------------------------------------------------------------------------------------------
    // @ Private methods
    // -----------------------------------------------------------------------------------------------------

    getAttributeStatusName(attributeStatus: number): string {
        // tslint:disable:no-bitwise

        if (attributeStatus === AttributeStatusPassed || attributeStatus === AttributeStatusPassedOverride) {
            return 'passed'

        } else if ((attributeStatus & AttributeStatusFailedScrutiny) !== 0 || (attributeStatus & AttributeStatusFailedSmart) !== 0) {
            return 'failed'
        } else if ((attributeStatus & AttributeStatusWarningScrutiny) !== 0) {
            return 'warn'
        }
        return ''
        // tslint:enable:no-bitwise
    }

    getAttributeScrutinyStatusName(attributeStatus: number): string {
        // tslint:disable:no-bitwise
        if ((attributeStatus & AttributeStatusFailedScrutiny) !== 0) {
            return 'failed'
        } else if ((attributeStatus & AttributeStatusWarningScrutiny) !== 0) {
            return 'warn'
        } else {
            return 'passed'
        }
        // tslint:enable:no-bitwise
    }

    getAttributeSmartStatusName(attributeStatus: number): string {
        // tslint:disable:no-bitwise
        if ((attributeStatus & AttributeStatusFailedSmart) !== 0) {
            return 'failed'
        } else {
            return 'passed'
        }
        // tslint:enable:no-bitwise
    }


    getAttributeName(attributeData: SmartAttributeModel): string {
        const attributeMetadata = this.metadata[attributeData.attribute_id]
        if (!attributeMetadata) {
            return 'Unknown Attribute Name'
        } else {
            return attributeMetadata.display_name
        }
    }

    getAttributeDescription(attributeData: SmartAttributeModel): string {
        const attributeMetadata = this.metadata[attributeData.attribute_id]
        if (!attributeMetadata) {
            return 'Unknown'
        } else {
            return attributeMetadata.description
        }
    }

    getAttributeValue(attributeData: SmartAttributeModel): number {
        if (this.isAta()) {
            const attributeMetadata = this.metadata[attributeData.attribute_id]
            if (!attributeMetadata) {
                return attributeData.value
            } else if (attributeMetadata.display_type === 'raw') {
                return attributeData.raw_value
            } else if (attributeMetadata.display_type === 'transformed' && attributeData.transformed_value) {
                return attributeData.transformed_value
            } else {
                return attributeData.value
            }
        } else {
            return attributeData.value
        }
    }

    getAttributeValueType(attributeData: SmartAttributeModel): string {
        if (this.isAta()) {
            const attributeMetadata = this.metadata[attributeData.attribute_id]
            if (!attributeMetadata) {
                return ''
            } else {
                return attributeMetadata.display_type
            }
        } else {
            return ''
        }
    }

    getAttributeIdeal(attributeData: SmartAttributeModel): string {
        if (this.isAta()) {
            return this.metadata[attributeData.attribute_id]?.display_type === 'raw' ? this.metadata[attributeData.attribute_id]?.ideal : ''
        } else {
            return this.metadata[attributeData.attribute_id]?.ideal
        }
    }

    getAttributeWorst(attributeData: SmartAttributeModel): number | string {
        const attributeMetadata = this.metadata[attributeData.attribute_id]
        if (!attributeMetadata) {
            return attributeData.worst
        } else {
            return attributeMetadata?.display_type === 'normalized' ? attributeData.worst : ''
        }
    }

    getAttributeThreshold(attributeData: SmartAttributeModel): number | string {
        if (this.isAta()) {
            const attributeMetadata = this.metadata[attributeData.attribute_id]
            if (!attributeMetadata || attributeMetadata.display_type === 'normalized') {
                return attributeData.thresh
            } else {
                // if(this.data.metadata[attribute_data.attribute_id].observed_thresholds){
                //
                // } else {
                // }
                // return ''
                return attributeData.thresh
            }
        } else {
            return (attributeData.thresh === -1 ? '' : attributeData.thresh)
        }
    }

    getAttributeCritical(attributeData: SmartAttributeModel): boolean {
        return this.metadata[attributeData.attribute_id]?.critical
    }

    getHiddenAttributes(): number {
        if (!this.smart_results || this.smart_results.length === 0) {
            return 0
        }

        let attributesLength = 0
        const attributes = this.smart_results[0]?.attrs
        if (attributes) {
            attributesLength = Object.keys(attributes).length
        }

        return attributesLength - this.smartAttributeDataSource.data.length
    }

    isAta(): boolean {
        return this.device.device_protocol === 'ATA'
    }

    isScsi(): boolean {
        return this.device.device_protocol === 'SCSI'
    }

    isNvme(): boolean {
        return this.device.device_protocol === 'NVMe'
    }

    private _generateSmartAttributeTableDataSource(smartResults: SmartModel[]): SmartAttributeModel[] {
        const smartAttributeDataSource: SmartAttributeModel[] = [];

        if (smartResults.length === 0) {
            return smartAttributeDataSource
        }
        const latestSmartResult = smartResults[0];
        let attributes: { [p: string]: SmartAttributeModel } = {}
        if (this.isScsi()) {
            this.smartAttributeTableColumns = ['status', 'name', 'value', 'thresh', 'history'];
            attributes = latestSmartResult.attrs
        } else if (this.isNvme()) {
            this.smartAttributeTableColumns = ['status', 'name', 'value', 'thresh', 'ideal', 'history'];
            attributes = latestSmartResult.attrs
        } else {
            // ATA
            attributes = latestSmartResult.attrs
            this.smartAttributeTableColumns = ['status', 'id', 'name', 'value', 'thresh', 'ideal', 'failure', 'history'];
        }

        for (const attrId in attributes) {
            const attr = attributes[attrId]

            // chart history data
            if (!attr.chartData) {


                const attrHistory = []
                for (const smartResult of smartResults) {
                    // attrHistory.push(this.getAttributeValue(smart_result.attrs[attrId]))

                    const chartDatapoint = {
                        x: formatDate(smartResult.date, 'MMMM dd, yyyy - HH:mm', this.locale),
                        y: this.getAttributeValue(smartResult.attrs[attrId])
                    }
                    const attributeStatusName = this.getAttributeStatusName(smartResult.attrs[attrId].status)
                    if (attributeStatusName === 'failed') {
                        chartDatapoint['strokeColor'] = '#F05252'
                        chartDatapoint['fillColor'] = '#F05252'
                    } else if (attributeStatusName === 'warn') {
                        chartDatapoint['strokeColor'] = '#C27803'
                        chartDatapoint['fillColor'] = '#C27803'
                    }
                    attrHistory.push(chartDatapoint)
                }

                // var rawHistory = (attr.history || []).map(hist_attr => this.getAttributeValue(hist_attr)).reverse()
                // rawHistory.push(this.getAttributeValue(attr))

                attributes[attrId].chartData = [
                    {
                        name: 'chart-line-sparkline',
                        // attrHistory needs to be reversed, so the newest data is on the right
                        // fixes #339
                        data: attrHistory.reverse()
                    }
                ]
            }
            // determine when to include the attributes in table.

            if (!this.onlyCritical || this.onlyCritical && this.metadata[attr.attribute_id]?.critical || attr.value < attr.thresh) {
                smartAttributeDataSource.push(attr)
            }
        }
        return smartAttributeDataSource
    }

    /**
     * Prepare the chart data from the data
     *
     * @private
     */
    private _prepareChartData(): void {

        // Account balance
        this.commonSparklineOptions = {
            chart: {
                type: 'bar',
                width: 100,
                height: 25,
                sparkline: {
                    enabled: true
                },
                animations: {
                    enabled: false
                }
            },
            // theme:{
            //     // @ts-ignore
            //     // mode:
            //     mode: 'dark',
            // },
            tooltip: {
                fixed: {
                    enabled: false
                },
                x: {
                    show: true
                },
                y: {
                    title: {
                        formatter: (seriesName) => {
                            return '';
                        }
                    }
                },
                marker: {
                    show: false
                },
                theme: this.determineTheme(this.config)

            },
            stroke: {
                width: 2,
                colors: ['#667EEA']
            }
        };
    }

    private determineTheme(config: AppConfig): string {
        if (config.theme === 'system') {
            return this.systemPrefersDark ? 'dark' : 'light'
        } else {
            return config.theme
        }
    }

    private _startDeviceIOPolling(scrutinyUUID: string): void {
        this._ioStop$.next();
        if (!scrutinyUUID) {
            return;
        }
        timer(0, 2000)
            .pipe(
                filter(() => !this.liveIOPaused),
                switchMap(() => this._detailService.getDeviceIOData(scrutinyUUID).pipe(catchError(() => of(null)))),
                takeUntil(this._ioStop$),
                takeUntil(this._unsubscribeAll)
            )
            .subscribe((io) => {
                this.deviceIO = io;
                this._updateDeviceIOChart();
            });
    }

    private _updateDeviceIOChart(): void {
        if (!this.deviceIO || !this.deviceIO.history || !this.deviceIO.history.length) {
            return;
        }
        const series = [
            {
                name: 'Read',
                data: this.deviceIO.history.map(s => ({ x: new Date(s.timestamp), y: s.read_bytes_per_sec }))
            },
            {
                name: 'Write',
                data: this.deviceIO.history.map(s => ({ x: new Date(s.timestamp), y: s.write_bytes_per_sec }))
            }
        ];
        if (this.deviceIOChart && this.ioChartOptions) {
            this.deviceIOChart.updateSeries(series, false);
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
                height: 230,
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
                    formatter: (value) => TransferRatePipe.formatRate(value, this.config?.file_size_si_units ?? true)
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
    }

    get detailEffectiveStatus(): 'passed' | 'failed' | 'connected' | 'unplugged' | 'host-offline' | 'unknown' {
        if (this.deviceIO) {
            if (!this.deviceIO.host_online) {
                return 'host-offline';
            }
            if (!this.deviceIO.online) {
                return 'unplugged';
            }
        }
        if (this.smart_results && this.smart_results.length > 0) {
            const s = this.deviceStatusForModelWithThreshold(
                this.device,
                true,
                this.config?.metrics?.status_threshold
            );
            return s === 'failed' ? 'failed' : 'passed';
        }
        if (this.deviceIO?.online) {
            return 'connected';
        }
        return 'unknown';
    }

    get detailStatusLabel(): string {
        switch (this.detailEffectiveStatus) {
            case 'passed': return 'Passed';
            case 'failed': return 'Failed';
            case 'connected': return 'Connected';
            case 'unplugged': return 'Unplugged';
            case 'host-offline': return 'Host Offline';
            default: return 'No Data';
        }
    }

    // -----------------------------------------------------------------------------------------------------
    // @ Public methods
    // -----------------------------------------------------------------------------------------------------

    toHex(decimalNumb: number | string): string {
        return '0x' + Number(decimalNumb).toString(16).padStart(2, '0').toUpperCase()
    }

    toggleOnlyCritical(): void {
        this.onlyCritical = !this.onlyCritical
        this.smartAttributeDataSource.data = this._generateSmartAttributeTableDataSource(this.smart_results);
    }

    openDialog(): void {
        const dialogRef = this.dialog.open(DetailSettingsComponent, {
            width: '600px',
            data: {scrutiny_uuid: this.device.scrutiny_uuid, friendly_name: this.device.friendly_name}
        });

        dialogRef.afterClosed().subscribe((friendlyName: string | undefined) => {
            // undefined when cancelled
            if (friendlyName !== undefined) {
                // new reference so the pure deviceTitle pipe re-runs
                this.device = {...this.device, friendly_name: friendlyName};
            }
        });
    }

    /**
     * Track by function for ngFor loops
     *
     * @param index
     * @param item
     */
    trackByFn(index: number, item: any): any {
        return index;
        // return item.id || index;
    }

}
