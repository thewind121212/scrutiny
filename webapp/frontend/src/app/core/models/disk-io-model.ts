export interface DiskIOSampleModel {
    timestamp: string;
    read_bytes_per_sec: number;
    write_bytes_per_sec: number;
    read_iops: number;
    write_iops: number;
    utilization_pct: number;
    total_read_bytes: number;
    total_write_bytes: number;
}

export interface DeviceIOModel {
    device_name: string;
    block_devices: string[];
    current: DiskIOSampleModel | null;
    history: DiskIOSampleModel[];
}

export interface DeviceSummaryIOResponseWrapper {
    success: boolean;
    data: {
        io: { [scrutiny_uuid: string]: DeviceIOModel };
    };
}

export interface DeviceIOResponseWrapper {
    success: boolean;
    data: {
        io: DeviceIOModel | null;
    };
}
