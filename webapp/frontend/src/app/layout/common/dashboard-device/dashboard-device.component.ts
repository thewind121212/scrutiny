import {Component, EventEmitter, Input, OnInit, Output} from '@angular/core';
import * as moment from 'moment';
import {takeUntil} from 'rxjs/operators';
import {AppConfig} from 'app/core/config/app.config';
import {ScrutinyConfigService} from 'app/core/config/scrutiny-config.service';
import {Subject} from 'rxjs';
import {MatDialog} from '@angular/material/dialog';
import {DashboardDeviceDeleteDialogComponent} from 'app/layout/common/dashboard-device-delete-dialog/dashboard-device-delete-dialog.component';
import {DeviceTitlePipe} from 'app/shared/device-title.pipe';
import {DeviceSummaryModel} from 'app/core/models/device-summary-model';
import {DeviceIOModel} from 'app/core/models/disk-io-model';
import {DeviceStatusPipe} from 'app/shared/device-status.pipe';
import {DashboardDeviceArchiveDialogComponent} from '../dashboard-device-archive-dialog/dashboard-device-archive-dialog.component';
import {DashboardDeviceArchiveDialogService} from '../dashboard-device-archive-dialog/dashboard-device-archive-dialog.service';

@Component({
    selector: 'app-dashboard-device',
    templateUrl: './dashboard-device.component.html',
    styleUrls: ['./dashboard-device.component.scss']
})
export class DashboardDeviceComponent implements OnInit {

    constructor(
        private _configService: ScrutinyConfigService,
        private _archiveService: DashboardDeviceArchiveDialogService,
        public dialog: MatDialog,
    ) {
        // Set the private defaults
        this._unsubscribeAll = new Subject();
    }

    @Input() deviceSummary: DeviceSummaryModel;
    @Input() deviceIO: DeviceIOModel | null = null;
    @Output() deviceArchived = new EventEmitter<string>();
    @Output() deviceUnarchived = new EventEmitter<string>();
    @Output() deviceDeleted = new EventEmitter<string>();

    config: AppConfig;

    private _unsubscribeAll: Subject<void>;

    deviceStatusForModelWithThreshold = DeviceStatusPipe.deviceStatusForModelWithThreshold

    get effectiveStatus(): 'passed' | 'failed' | 'connected' | 'unplugged' | 'host-offline' | 'unknown' {
        if (this.deviceIO) {
            if (!this.deviceIO.host_online) {
                return 'host-offline';
            }
            if (!this.deviceIO.online) {
                return 'unplugged';
            }
        }
        if (this.deviceSummary?.smart?.collector_date) {
            const s = this.deviceStatusForModelWithThreshold(
                this.deviceSummary.device,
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

    get statusLabel(): string {
        switch (this.effectiveStatus) {
            case 'passed': return 'Passed';
            case 'failed': return 'Failed';
            case 'connected': return 'Connected';
            case 'unplugged': return 'Unplugged';
            case 'host-offline': return 'Host Offline';
            default: return 'No Data';
        }
    }

    get driveIconClass(): string {
        const proto = (this.deviceSummary?.device?.device_protocol || '').toUpperCase();
        if (proto === 'NVME') {
            return 'fa-microchip';
        }
        if (proto === 'MMC') {
            return 'fa-sd-card';
        }
        return 'fa-hard-drive';
    }

    ngOnInit(): void {
        // Subscribe to config changes
        this._configService.config$
            .pipe(takeUntil(this._unsubscribeAll))
            .subscribe((config: AppConfig) => {
                this.config = config;
            });
    }


    // -----------------------------------------------------------------------------------------------------
    // @ Public methods
    // -----------------------------------------------------------------------------------------------------

    classDeviceLastUpdatedOn(deviceSummary: DeviceSummaryModel): string {
        const deviceStatus = DeviceStatusPipe.deviceStatusForModelWithThreshold(deviceSummary.device, !!deviceSummary.smart, this.config.metrics.status_threshold)
        if (deviceStatus === 'failed') {
            return 'text-red' // if the device has failed, always highlight in red
        } else if (deviceStatus === 'passed') {
            if (moment().subtract(14, 'days').isBefore(deviceSummary.smart.collector_date)) {
                // this device was updated in the last 2 weeks.
                return 'text-green'
            } else if (moment().subtract(1, 'months').isBefore(deviceSummary.smart.collector_date)) {
                // this device was updated in the last month
                return 'text-yellow'
            } else {
                // last updated more than a month ago.
                return 'text-red'
            }
        } else {
            return ''
        }
    }

    openArchiveDialog(): void {
        if(this.deviceSummary.device.archived){
            this._archiveService.unarchiveDevice(this.deviceSummary.device.scrutiny_uuid).subscribe((result) => {
                if(result) {
                    this.deviceUnarchived.emit(this.deviceSummary.device.scrutiny_uuid)
                }
            })
            return;
        }
        const dialogRef = this.dialog.open(DashboardDeviceArchiveDialogComponent, {
            data: {
                scrutiny_uuid: this.deviceSummary.device.scrutiny_uuid,
                title: DeviceTitlePipe.deviceTitleWithFallback(this.deviceSummary.device, this.config.dashboard_display)
            }
        });
        dialogRef.afterClosed().subscribe(result => {
            if(result) {
                this.deviceArchived.emit(this.deviceSummary.device.scrutiny_uuid);
            }
        })
    }

    openDeleteDialog(): void {
        const dialogRef = this.dialog.open(DashboardDeviceDeleteDialogComponent, {
            // width: '250px',
            data: {
                scrutiny_uuid: this.deviceSummary.device.scrutiny_uuid,
                title: DeviceTitlePipe.deviceTitleWithFallback(this.deviceSummary.device, this.config.dashboard_display)
            }
        });

        dialogRef.afterClosed().subscribe(result => {
            console.log('The dialog was closed', result);
            if (result.success) {
                this.deviceDeleted.emit(this.deviceSummary.device.scrutiny_uuid)
            }
        });
    }
}
