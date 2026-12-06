import {Pipe, PipeTransform} from '@angular/core';

@Pipe({name: 'transferRate'})
export class TransferRatePipe implements PipeTransform {

    static formatRate(bytesPerSec: number = 0, si = true, dp = 1): string {
        if (bytesPerSec == null || isNaN(bytesPerSec) || bytesPerSec <= 0) {
            return '0 B/s';
        }
        const thresh = si ? 1000 : 1024;
        if (bytesPerSec < thresh) {
            return Math.round(bytesPerSec) + ' B/s';
        }
        const units = si
            ? ['KB/s', 'MB/s', 'GB/s', 'TB/s']
            : ['KiB/s', 'MiB/s', 'GiB/s', 'TiB/s'];
        let u = -1;
        let val = bytesPerSec;
        const r = 10 ** dp;
        do {
            val /= thresh;
            ++u;
        } while (Math.round(Math.abs(val) * r) / r >= thresh && u < units.length - 1);

        return val.toFixed(dp) + ' ' + units[u];
    }

    transform(bytesPerSec: number = 0, si = true, dp = 1): string {
        return TransferRatePipe.formatRate(bytesPerSec, si, dp);
    }
}
