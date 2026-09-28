'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const { collectPiHealth } = require('../../src/cloud-gateway/pi-health');

const PI_FILES = {
  '/sys/class/thermal/thermal_zone0/temp': '48765\n',
  '/sys/class/net/eth0/address': 'dc:a6:32:ab:cd:ef\n',
  '/proc/meminfo': 'MemTotal:        3885396 kB\nMemFree:          214504 kB\nMemAvailable:    2837156 kB\nBuffers:          123456 kB\n',
};

function fakeFs(files = PI_FILES) {
  return {
    readFileSync: (p) => {
      if (files[p] == null) throw new Error(`ENOENT: ${p}`);
      return files[p];
    },
  };
}

describe('collectPiHealth', () => {
  test('reads temperature, MAC, RAM, and decodes an under-voltage throttled flag', () => {
    const health = collectPiHealth({
      fs: fakeFs(),
      execFileSync: () => 'throttled=0x50005\n',
    });
    assert.equal(health.cpu_temp_c, 48.8);
    assert.equal(health.mac_id, 'dc:a6:32:ab:cd:ef');
    assert.equal(health.ram_free_mb, 209);
    assert.equal(health.ram_available_mb, 2771);
    // 0x50005: bits 0+2 (under-voltage + throttled now), 16+18 (both since boot)
    assert.deepEqual(health.low_voltage, {
      now: true,
      since_boot: true,
      throttled_now: true,
      throttled_since_boot: true,
      raw: '0x50005',
    });
  });

  test('healthy panel decodes to all-false low_voltage', () => {
    const health = collectPiHealth({ fs: fakeFs(), execFileSync: () => 'throttled=0x0\n' });
    assert.deepEqual(health.low_voltage, { now: false, since_boot: false, throttled_now: false, throttled_since_boot: false, raw: '0x0' });
  });

  test('falls back to wlan0 when eth0 is absent', () => {
    const files = { ...PI_FILES };
    delete files['/sys/class/net/eth0/address'];
    files['/sys/class/net/wlan0/address'] = 'b8:27:eb:12:34:56\n';
    const health = collectPiHealth({ fs: fakeFs(files), execFileSync: () => 'throttled=0x0\n' });
    assert.equal(health.mac_id, 'b8:27:eb:12:34:56');
  });

  test('degrades to nulls off-Pi (no sysfs, no vcgencmd) without throwing', () => {
    const health = collectPiHealth({
      fs: fakeFs({}),
      execFileSync: () => {
        throw new Error('vcgencmd: not found');
      },
    });
    // Every probe that reads the machine degrades to null. process_rss_mb is the
    // one exception - it reads this Node process, which always exists.
    for (const f of ['cpu_temp_c', 'mac_id', 'ram_free_mb', 'ram_available_mb', 'ram_total_mb',
                     'low_voltage', 'uptime_sec', 'load', 'disk', 'clock_synced', 'network']) {
      assert.equal(health[f], null, `${f} should be null off-Pi`);
    }
    assert.equal(typeof health.process_rss_mb, 'number');
  });
});

const ROUTE_VIA = (iface) =>
  `Iface\tDestination\tGateway\tFlags\tRefCnt\tUse\tMetric\tMask\n${iface}\t00000000\tC0A80101\t0003\t0\t0\t100\t00000000\n${iface}\tC0A80100\t00000000\t0001\t0\t0\t100\tFFFFFF00\n`;

describe('collectPiHealth - network', () => {
  test('Wi-Fi uplink includes signal dBm and link quality from /proc/net/wireless', () => {
    const files = {
      ...PI_FILES,
      '/proc/net/route': ROUTE_VIA('wlan0'),
      '/proc/net/wireless':
        'Inter-| sta-|   Quality        |   Discarded packets               | Missed | WE\n face | tus | link level noise |  nwid  crypt   frag  retry   misc | beacon | 22\n wlan0: 0000   54.  -56.  -256        0      0      0      0      0        0\n',
    };
    // No `iw` and no `iwgetid` here: the /proc fallback alone still yields signal.
    const health = collectPiHealth({
      fs: fakeFs(files),
      execFileSync: (cmd) => {
        if (cmd === 'vcgencmd') return 'throttled=0x0\n';
        throw new Error(`${cmd}: not found`);
      },
      env: {},
    });
    assert.deepEqual(health.network, {
      interface: 'wlan0',
      type: 'wifi',
      wifi: { ssid: null, bssid: null, signal_dbm: -56, link_quality: 54, freq_mhz: null, band: null, tx_bitrate_mbps: null },
    });
  });

  test('ethernet uplink reports type only (no signal concept)', () => {
    const files = { ...PI_FILES, '/proc/net/route': ROUTE_VIA('eth0') };
    const health = collectPiHealth({ fs: fakeFs(files), execFileSync: () => 'throttled=0x0\n', env: {} });
    assert.deepEqual(health.network, { interface: 'eth0', type: 'ethernet' });
  });

  test('cellular uplink (SIM7600G as usb0) reads ModemManager percent and AT+CSQ dBm', () => {
    const files = { ...PI_FILES, '/proc/net/route': ROUTE_VIA('usb0') };
    const health = collectPiHealth({
      fs: fakeFs(files),
      execFileSync: (cmd, args) => {
        if (cmd === 'vcgencmd') return 'throttled=0x0\n';
        if (cmd === 'mmcli') return "  signal quality: '75' (recent)\n";
        if (cmd === 'stty') return '';
        if (cmd === 'sh') return 'AT+CSQ\r\r\n+CSQ: 22,0\r\n\r\nOK\r\n';
        throw new Error(`unexpected ${cmd}`);
      },
      env: { BUSDUCT_MODEM_AT_PORT: '/dev/ttyUSB2' },
    });
    assert.deepEqual(health.network, {
      interface: 'usb0',
      type: 'cellular',
      cellular: {
        signal_percent: 75, signal_dbm: -69, csq: 22, // -113 + 2*22
        operator: null, access_tech: null, registration: null, modem_state: null,
      },
    });
  });

  test('cellular with neither ModemManager nor AT port still reports the uplink type', () => {
    const files = { ...PI_FILES, '/proc/net/route': ROUTE_VIA('ppp0') };
    const health = collectPiHealth({
      fs: fakeFs(files),
      execFileSync: (cmd) => {
        if (cmd === 'vcgencmd') return 'throttled=0x0\n';
        throw new Error('not installed');
      },
      env: {},
    });
    assert.deepEqual(health.network, {
      interface: 'ppp0',
      type: 'cellular',
      cellular: {
        signal_percent: null, signal_dbm: null, csq: null,
        operator: null, access_tech: null, registration: null, modem_state: null,
      },
    });
  });

  test('no default route -> network null, nothing throws', () => {
    const health = collectPiHealth({ fs: fakeFs(PI_FILES), execFileSync: () => 'throttled=0x0\n', env: {} });
    assert.equal(health.network, null);
  });
});

describe('heartbeat carries the system snapshot', () => {
  test('sendHeartbeat includes system fields and the queued payload carries them', async () => {
    const fs = require('node:fs');
    const os = require('node:os');
    const path = require('node:path');
    const { createGateway, sendHeartbeat } = require('../../src/cloud-gateway/node-red');
    const gw = createGateway({ outboxDir: fs.mkdtempSync(path.join(os.tmpdir(), 'busduct-hb-test-')) });
    gw.outbox.stop();

    const status = sendHeartbeat(gw, { fwVersion: 'x', configVersions: { modbus: 1 } });
    assert.ok(status.system, 'status carries the snapshot');
    assert.ok('cpu_temp_c' in status.system && 'mac_id' in status.system && 'low_voltage' in status.system);

    await gw.outbox.drain();
    const hb = gw.transport.published[0];
    assert.ok(hb.payload.system, 'published heartbeat carries system');
    assert.ok('ram_available_mb' in hb.payload.system);
  });
});

const IW_LINK = `Connected to dc:a6:32:11:22:33 (on wlan0)
	SSID: Godrej Plant Floor 2
	freq: 5180
	RX: 1234567 bytes (8901 packets)
	TX: 234567 bytes (3456 packets)
	signal: -58 dBm
	tx bitrate: 234.0 MBit/s VHT-MCS 8 80MHz short GI VHT-NSS 2
`;

describe('Wi-Fi association detail (user request 2026-09-01)', () => {
  const wifiFiles = {
    ...PI_FILES,
    '/proc/net/route': ROUTE_VIA('wlan0'),
    '/proc/net/wireless':
      'Inter-| sta-|   Quality        |   Discarded packets\n face | tus | link level noise |\n wlan0: 0000   61.  -58.  -256        0\n',
  };
  const withIw = (extra = {}) => collectPiHealth({
    fs: fakeFs(wifiFiles),
    execFileSync: (cmd, args) => {
      if (cmd === 'vcgencmd') return 'throttled=0x0\n';
      if (cmd === 'iw') { assert.deepEqual(args, ['dev', 'wlan0', 'link']); return IW_LINK; }
      throw new Error(`${cmd}: not found`);
    },
    env: {},
    ...extra,
  });

  test('reads SSID, BSSID, band and bitrate from a single `iw dev link` call', () => {
    const w = withIw().network.wifi;
    assert.equal(w.ssid, 'Godrej Plant Floor 2', 'SSIDs contain spaces - take the line, not a token');
    assert.equal(w.bssid, 'dc:a6:32:11:22:33');
    assert.equal(w.freq_mhz, 5180);
    assert.equal(w.band, '5GHz');
    assert.equal(w.signal_dbm, -58);
    assert.equal(w.tx_bitrate_mbps, 234);
  });

  test('link_quality still comes from /proc, which `iw` has no equivalent for', () => {
    assert.equal(withIw().network.wifi.link_quality, 61);
  });

  test('falls back to iwgetid for the SSID when `iw` is absent', () => {
    // wireless-tools is not installed by default on Bookworm, and `iw` is not on
    // every older image either - so neither source can be the only one.
    const health = collectPiHealth({
      fs: fakeFs(wifiFiles),
      execFileSync: (cmd) => {
        if (cmd === 'vcgencmd') return 'throttled=0x0\n';
        if (cmd === 'iwgetid') return 'Godrej Plant Floor 2\n';
        throw new Error(`${cmd}: not found`);
      },
      env: {},
    });
    assert.equal(health.network.wifi.ssid, 'Godrej Plant Floor 2');
    assert.equal(health.network.wifi.signal_dbm, -58, 'and /proc still supplies signal');
  });

  test('band is derived from frequency, not guessed', () => {
    for (const [freq, band] of [[2437, '2.4GHz'], [5180, '5GHz'], [5955, '6GHz']]) {
      const health = collectPiHealth({
        fs: fakeFs(wifiFiles),
        execFileSync: (cmd) => {
          if (cmd === 'vcgencmd') return 'throttled=0x0\n';
          if (cmd === 'iw') return IW_LINK.replace('freq: 5180', `freq: ${freq}`);
          throw new Error('nope');
        },
        env: {},
      });
      assert.equal(health.network.wifi.band, band, `${freq} MHz`);
    }
  });
});

describe('cellular dongle detail', () => {
  const MMCLI_K = `modem.generic.state                     : connected
modem.generic.signal-quality.value      : 68
modem.generic.access-technologies.value[1] : lte
modem.3gpp.operator-name                : Airtel
modem.3gpp.registration-state           : home
`;
  const cell = (execFileSync, env = {}) => collectPiHealth({
    fs: fakeFs({ ...PI_FILES, '/proc/net/route': ROUTE_VIA('wwan0') }),
    execFileSync, env,
  }).network.cellular;

  test('mmcli -K supplies operator, technology and registration, not just signal', () => {
    const c = cell((cmd, args) => {
      if (cmd === 'vcgencmd') return 'throttled=0x0\n';
      if (cmd === 'mmcli') { assert.deepEqual(args, ['-m', 'any', '-K']); return MMCLI_K; }
      throw new Error('nope');
    });
    assert.equal(c.signal_percent, 68);
    assert.equal(c.operator, 'Airtel');
    assert.equal(c.access_tech, 'lte');
    assert.equal(c.registration, 'home');
    assert.equal(c.modem_state, 'connected');
  });

  test('falls back to human mmcli output when -K is unsupported', () => {
    let calls = 0;
    const c = cell((cmd, args) => {
      if (cmd === 'vcgencmd') return 'throttled=0x0\n';
      if (cmd === 'mmcli') {
        calls += 1;
        if (args.includes('-K')) throw new Error('unrecognized option');
        return "  Status |   signal quality: '55' (recent)\n  3GPP | operator name: Vi India\n       | registration: roaming\n";
      }
      throw new Error('nope');
    });
    assert.equal(calls, 2, 'tries -K first, then the human form');
    assert.equal(c.signal_percent, 55);
    assert.equal(c.operator, 'Vi India');
    assert.equal(c.registration, 'roaming');
  });

  test('CSQ 99 means "unknown", and must not decode as a strong signal', () => {
    // -113 + 2*99 = +85 dBm, which would read as an impossibly good link.
    const c = cell((cmd) => {
      if (cmd === 'vcgencmd') return 'throttled=0x0\n';
      if (cmd === 'stty') return '';
      if (cmd === 'sh') return '\r\n+CSQ: 99,99\r\n\r\nOK\r\n';
      throw new Error('nope');
    }, { BUSDUCT_MODEM_AT_PORT: '/dev/ttyUSB2' });
    assert.equal(c.csq, 99);
    assert.equal(c.signal_dbm, null);
  });
});

describe('additional Pi health parameters', () => {
  const DF = 'Filesystem 1024-blocks     Used Available Capacity Mounted on\n/dev/root   30218364 11402544  17557988      40% /\n';
  const files = {
    ...PI_FILES,
    '/proc/uptime': '867543.21 3412345.67\n',
    '/proc/loadavg': '0.52 0.48 0.44 1/523 12345\n',
    '/proc/cpuinfo': 'processor\t: 0\n\nprocessor\t: 1\n\nprocessor\t: 2\n\nprocessor\t: 3\n\n',
  };
  const exec = (cmd, args) => {
    if (cmd === 'vcgencmd') return 'throttled=0x0\n';
    if (cmd === 'df') return DF;
    if (cmd === 'timedatectl') return 'yes\n';
    throw new Error(`${cmd}: not found`);
  };
  const health = (env = {}) => collectPiHealth({ fs: fakeFs(files), execFileSync: exec, env });

  test('disk free is reported per filesystem - the SD card holds both historian and outbox', () => {
    const [root] = health().disk;
    assert.equal(root.path, '/');
    assert.equal(root.free_mb, 17146);
    assert.equal(root.total_mb, 29510);
    assert.equal(root.used_pct, 41.9);
  });

  test('extra filesystems can be named for sites that split historian or outbox off', () => {
    const seen = [];
    collectPiHealth({
      fs: fakeFs(files),
      execFileSync: (cmd, args) => { if (cmd === 'df') seen.push(args[2]); return exec(cmd, args); },
      env: { BUSDUCT_HEALTH_DISK_PATHS: '/var/busduct:/var/lib/influxdb' },
    });
    assert.deepEqual(seen, ['/', '/var/busduct', '/var/lib/influxdb']);
  });

  test('uptime is reported so a reboot between heartbeats is detectable', () => {
    // An unexplained reboot is how an intermittent brown-out announces itself.
    assert.equal(health().uptime_sec, 867543);
  });

  test('load carries the core count it has to be read against', () => {
    assert.deepEqual(health().load, { avg1: 0.52, avg5: 0.48, avg15: 0.44, cpus: 4 });
  });

  test('RAM total is reported alongside free/available', () => {
    assert.equal(health().ram_total_mb, 3794);
  });

  test('clock sync is a boolean, since edge_utc timestamps depend on it', () => {
    assert.equal(health().clock_synced, true);
    const unsynced = collectPiHealth({
      fs: fakeFs(files),
      execFileSync: (cmd, args) => (cmd === 'timedatectl' ? 'no\n' : exec(cmd, args)),
      env: {},
    });
    assert.equal(unsynced.clock_synced, false);
  });

  test('a probe that fails takes only its own field down', () => {
    // The whole point: a health snapshot must never break the heartbeat carrying it.
    const partial = collectPiHealth({
      fs: fakeFs(files),
      execFileSync: (cmd, args) => {
        if (cmd === 'df' || cmd === 'timedatectl') throw new Error('boom');
        return exec(cmd, args);
      },
      env: {},
    });
    assert.equal(partial.disk, null);
    assert.equal(partial.clock_synced, null);
    assert.equal(partial.uptime_sec, 867543, 'unrelated fields survive');
    assert.equal(partial.load.cpus, 4);
  });
});

describe('summarizeSystemHealth - the Device Health tile', () => {
  const { summarizeSystemHealth } = require('../../src/cloud-gateway/pi-health');
  const base = {
    cpu_temp_c: 52.6, ram_available_mb: 2771, ram_total_mb: 3794,
    uptime_sec: 867543, load: { avg1: 0.5, avg5: 0.4, avg15: 0.3, cpus: 4 },
    disk: [{ path: '/', free_mb: 17146, total_mb: 29510, used_pct: 41.9 }],
    clock_synced: true, network: null,
  };
  const wifi = (over = {}) => ({
    interface: 'wlan0', type: 'wifi',
    wifi: { ssid: 'Plant Floor 2', bssid: 'aa:bb:cc:dd:ee:ff', signal_dbm: -58,
            link_quality: 61, freq_mhz: 5180, band: '5GHz', tx_bitrate_mbps: 234, ...over },
  });

  test('the SSID is the headline - the whole point of the tile', () => {
    // "-58 dBm" does not tell a technician whether the panel is on the right AP.
    const s = summarizeSystemHealth({ ...base, network: wifi() });
    assert.match(s.uplink.label, /Wi-Fi.*Plant Floor 2/);
    assert.match(s.uplink.detail, /-58 dBm/);
    assert.match(s.uplink.detail, /5GHz/);
    assert.match(s.uplink.detail, /234 Mbps/);
    assert.equal(s.uplink.quality, 'good');
  });

  test('Wi-Fi signal grades into good / fair / poor, and only poor warns', () => {
    for (const [dbm, quality] of [[-55, 'good'], [-70, 'fair'], [-82, 'poor']]) {
      const s = summarizeSystemHealth({ ...base, network: wifi({ signal_dbm: dbm }) });
      assert.equal(s.uplink.quality, quality, `${dbm} dBm`);
      assert.equal(s.warnings.some((w) => /Weak Wi-Fi/.test(w)), quality === 'poor', `${dbm} dBm warning`);
    }
  });

  test('a cellular dongle leads with the operator and flags roaming', () => {
    const s = summarizeSystemHealth({
      ...base,
      network: { interface: 'wwan0', type: 'cellular',
        cellular: { signal_percent: 68, signal_dbm: -69, csq: 22, operator: 'Airtel',
                    access_tech: 'lte', registration: 'roaming', modem_state: 'connected' } },
    });
    assert.match(s.uplink.label, /Cellular.*Airtel/);
    assert.match(s.uplink.detail, /68%/);
    assert.match(s.uplink.detail, /LTE/);
    assert.match(s.uplink.detail, /ROAMING/, 'roaming is a billing surprise, so it is shown');
    assert.equal(s.uplink.quality, 'good');
  });

  test('ethernet has no signal concept and is never graded down', () => {
    const s = summarizeSystemHealth({ ...base, network: { interface: 'eth0', type: 'ethernet' } });
    assert.equal(s.uplink.label, 'Ethernet');
    assert.equal(s.uplink.quality, 'good');
  });

  test('no default route reads as "No uplink", not as a healthy panel', () => {
    const s = summarizeSystemHealth(base);
    assert.equal(s.uplink.label, 'No uplink');
    assert.equal(s.uplink.quality, 'unknown');
  });

  test('a healthy panel raises no warnings', () => {
    const s = summarizeSystemHealth({ ...base, network: wifi() });
    assert.deepEqual(s.warnings, []);
    assert.equal(s.ok, true);
  });

  test('a nearly-full disk warns, and names the stake', () => {
    // The SD card holds the historian AND the outbox; this is not a nag.
    const s = summarizeSystemHealth({ ...base, network: wifi(), disk: [{ path: '/', free_mb: 900, total_mb: 29510, used_pct: 96.9 }] });
    assert.match(s.warnings[0], /96\.9% full/);
    assert.match(s.warnings[0], /historian and outbox/);
    assert.equal(s.ok, false);
  });

  test('an unsynchronised clock warns - nothing else would show it', () => {
    const s = summarizeSystemHealth({ ...base, network: wifi(), clock_synced: false });
    assert.ok(s.warnings.some((w) => /Clock not synchronised/.test(w)));
  });

  test('load only warns against the core count, not an absolute number', () => {
    const quiet = summarizeSystemHealth({ ...base, network: wifi(), load: { avg1: 3, avg5: 3, avg15: 3, cpus: 4 } });
    assert.deepEqual(quiet.warnings, [], 'load 3 on 4 cores is fine');
    const busy = summarizeSystemHealth({ ...base, network: wifi(), load: { avg1: 3, avg5: 3, avg15: 3, cpus: 1 } });
    assert.ok(busy.warnings.some((w) => /Load 3 on 1 cores/.test(w)));
  });

  test('an all-null snapshot renders without throwing', () => {
    // Off-Pi, or every probe failed. The tile must degrade, not crash the view.
    const s = summarizeSystemHealth({});
    assert.equal(s.uplink.label, 'No uplink');
    assert.equal(s.cpu_temp, null);
    assert.equal(s.disk, null);
    assert.deepEqual(s.warnings, []);
    assert.doesNotThrow(() => summarizeSystemHealth(null));
  });
});

describe('which time source the panel is actually on (2026-09-28)', () => {
  /*
   * From a panel found three days behind while the dashboard read "connected".
   * `clock_synced` is one bit and tells an engineer nothing they can act on -
   * in particular it cannot distinguish "synced from the site NTP server" from
   * "synced from the public pool because the site server never answered", which
   * on a network that blocks outbound UDP 123 is the difference between the
   * intended configuration and a panel living on borrowed time.
   */
  const TIMESYNC = 'ServerName=ntp.site.local\nServerAddress=10.0.0.5\nPollIntervalUSec=2min8s\n'
                 + 'LinkNTPServers=\nSystemNTPServers=ntp.site.local ntp2.site.local\n'
                 + 'FallbackNTPServers=2.debian.pool.ntp.org\n';
  const CONF = '# comment\n[Time]\nNTP=ntp.site.local ntp2.site.local\nFallbackNTP=2.debian.pool.ntp.org\n';

  const probe = ({ conf = CONF, timesync = TIMESYNC, synced = 'yes', rtc = false } = {}) =>
    collectPiHealth({
      fs: {
        readFileSync: (p) => {
          if (p === '/etc/systemd/timesyncd.conf') {
            if (conf == null) throw new Error('ENOENT');
            return conf;
          }
          throw new Error(`ENOENT: ${p}`);
        },
        existsSync: (p) => (p === '/dev/rtc0' ? rtc : false),
      },
      execFileSync: (cmd, args) => {
        if (cmd !== 'timedatectl') throw new Error(`${cmd}: not found`);
        if (args.includes('show-timesync')) {
          if (timesync == null) throw new Error('unknown command');
          return timesync;
        }
        return `${synced}\n`;
      },
      env: {},
    }).clock;

  test('names the server in use and marks it as the CONFIGURED one', () => {
    const c = probe();
    assert.equal(c.server, 'ntp.site.local');
    assert.equal(c.address, '10.0.0.5');
    assert.equal(c.source, 'configured');
    assert.deepEqual(c.configured, ['ntp.site.local', 'ntp2.site.local']);
  });

  test('a server from FallbackNTP is reported as fallback, not as configured', () => {
    // The whole point: the site server is not answering and the panel's time now
    // depends on internet reachability that nothing else here depends on.
    const c = probe({ timesync: 'ServerName=2.debian.pool.ntp.org\nServerAddress=1.2.3.4\n' });
    assert.equal(c.source, 'fallback');
  });

  test('a server in neither list reads "unknown" rather than being guessed at', () => {
    // DHCP option 42, or a drop-in under timesyncd.conf.d that we deliberately
    // do not read. Claiming either label would be a fabrication.
    const c = probe({ timesync: 'ServerName=192.168.1.1\nServerAddress=192.168.1.1\n' });
    assert.equal(c.source, 'unknown');
  });

  test('a hardware RTC is detected by file test, not by spawning anything', () => {
    assert.equal(probe({ rtc: true }).rtc, true);
    assert.equal(probe({ rtc: false }).rtc, false, 'a stock Pi 4 has none');
  });

  test('an empty NTP= means the pool IS the intended source', () => {
    const c = probe({ conf: '[Time]\nNTP=\nFallbackNTP=2.debian.pool.ntp.org\n',
                      timesync: 'ServerName=2.debian.pool.ntp.org\n' });
    assert.deepEqual(c.configured, []);
    assert.equal(c.source, 'fallback');
  });

  test('commented-out settings are not read as configuration', () => {
    const c = probe({ conf: '#NTP=ignored.example\n;FallbackNTP=also.ignored\n[Time]\nNTP=real.example\n',
                      timesync: 'ServerName=real.example\n' });
    assert.deepEqual(c.configured, ['real.example']);
    assert.equal(c.source, 'configured');
  });

  test('an older systemd without show-timesync degrades to nulls, not a throw', () => {
    const c = probe({ timesync: null });
    assert.equal(c.server, null);
    assert.equal(c.source, null);
    assert.deepEqual(c.configured, ['ntp.site.local', 'ntp2.site.local'], 'the config still reads');
  });

  test('the RUNTIME list wins over the config file - it sees drop-ins and DHCP', () => {
    // systemd has already merged timesyncd.conf.d and resolved DHCP by the time
    // it answers; the file has not. Reading the file alone would report a
    // drop-in server as 'unknown'.
    const c = probe({ conf: 'NTP=stale.from.file\n' });
    assert.deepEqual(c.configured, ['ntp.site.local', 'ntp2.site.local']);
    assert.equal(c.source, 'configured');
  });

  test('no config file at all still reports fully, because the runtime answered', () => {
    const c = probe({ conf: null });
    assert.deepEqual(c.configured, ['ntp.site.local', 'ntp2.site.local']);
    assert.equal(c.source, 'configured');
  });

  test('the file is the FALLBACK when the runtime cannot answer', () => {
    // An older systemd without show-timesync. Reporting what was INTENDED still
    // beats reporting nothing.
    const c = probe({ timesync: null, conf: '[Time]\nNTP=a.example b.example\n' });
    assert.deepEqual(c.configured, ['a.example', 'b.example']);
    assert.equal(c.server, null, 'but it cannot know which one is in use');
  });

  test('neither source available reports empty rather than throwing', () => {
    const c = probe({ timesync: null, conf: null });
    assert.deepEqual(c.configured, []);
    assert.equal(c.source, null);
  });

  test('a DHCP-supplied server is named as such - it OVERRIDES the configured list', () => {
    // The trap: option 42 is tried BEFORE `NTP=`, so a site DHCP server
    // silently defeats the priority an engineer just typed in. Labelling it
    // 'unknown' (the old behaviour) hid exactly the case worth knowing about.
    const c = probe({
      timesync: 'ServerName=192.168.1.1\nServerAddress=192.168.1.1\n'
              + 'LinkNTPServers=192.168.1.1\nSystemNTPServers=ntp.site.local\n'
              + 'FallbackNTPServers=2.debian.pool.ntp.org\n',
    });
    assert.equal(c.source, 'dhcp');
    assert.deepEqual(c.dhcp, ['192.168.1.1']);
    assert.deepEqual(c.configured, ['ntp.site.local'], 'which is being overridden');
  });

  test('DHCP is checked FIRST, since a server can be in two lists and DHCP wins', () => {
    const c = probe({
      timesync: 'ServerName=ntp.site.local\nLinkNTPServers=ntp.site.local\n'
              + 'SystemNTPServers=ntp.site.local\n',
    });
    assert.equal(c.source, 'dhcp', 'the same name in both must resolve to what actually wins');
  });

  test('the collector never breaks the snapshot around it', () => {
    // Same rule as every other probe here: a health snapshot must not break the
    // heartbeat carrying it.
    const h = collectPiHealth({
      fs: { readFileSync: () => { throw new Error('boom'); } },   // no existsSync either
      execFileSync: () => { throw new Error('boom'); },
      env: {},
    });
    assert.equal(h.clock.rtc, false);
    assert.equal(h.clock.server, null);
    assert.deepEqual(h.clock.configured, []);
  });
});

describe('the time line on the Panel & Uplink tile (2026-09-28)', () => {
  const { summarizeSystemHealth } = require('../../src/cloud-gateway/pi-health');
  const base = {
    cpu_temp_c: 45, ram_available_mb: 5300, ram_total_mb: 7600,
    disk: [{ path: '/', free_mb: 36600, total_mb: 58000, used_pct: 37 }],
    uptime_sec: 147600, load: { avg1: 1, avg5: 1, avg15: 1, cpus: 4 }, network: null,
  };
  const sum = (over) => summarizeSystemHealth({ ...base, ...over });

  test('an unsynced clock NAMES the server that is not answering', () => {
    // "Clock not synchronised" sends an engineer to look at the internet link,
    // which is up. The actionable fact is that UDP 123 to THIS address is not
    // getting through.
    const s = sum({ clock_synced: false, clock: { configured: ['10.0.0.5'], server: null, rtc: false } });
    assert.ok(s.warnings.includes('Clock not synchronised - no reply from 10.0.0.5'), s.warnings.join(' | '));
  });

  test('with no server configured it falls back to the generic wording', () => {
    const s = sum({ clock_synced: false, clock: { configured: [], server: null, rtc: false } });
    assert.ok(s.warnings.includes('Clock not synchronised - timestamps unreliable'));
  });

  test('synced from the site server warns about nothing', () => {
    const s = sum({ clock_synced: true,
                    clock: { server: 'ntp.site.local', source: 'configured', configured: ['ntp.site.local'], rtc: true } });
    assert.deepEqual(s.warnings, []);
    assert.equal(s.clock, 'synced · ntp.site.local (configured) · RTC fitted');
  });

  test('synced from the FALLBACK warns, because the site source is down', () => {
    const s = sum({ clock_synced: true,
                    clock: { server: '2.debian.pool.ntp.org', source: 'fallback', configured: ['ntp.site.local'], rtc: false } });
    assert.ok(s.warnings.some((w) => /public fallback/.test(w)), s.warnings.join(' | '));
  });

  test('...but NOT when the pool is the intended source', () => {
    // `NTP=` empty means the operator chose the pool. A permanent banner there
    // would be noise, and noise is what gets banners ignored.
    const s = sum({ clock_synced: true,
                    clock: { server: '2.debian.pool.ntp.org', source: 'fallback', configured: [], rtc: false } });
    assert.deepEqual(s.warnings, []);
  });

  test('a missing RTC is stated, never warned about', () => {
    // A stock Pi 4 has no battery-backed clock. Warning would be permanent,
    // unfixable-in-software noise on every panel in the fleet.
    const s = sum({ clock_synced: true,
                    clock: { server: 'ntp.site.local', source: 'configured', configured: ['ntp.site.local'], rtc: false } });
    assert.deepEqual(s.warnings, []);
    assert.match(s.clock, /no RTC/);
  });

  test('off-Pi there is no time line at all, rather than a misleading one', () => {
    assert.equal(sum({ clock_synced: null, clock: null }).clock, null);
  });
});

describe('three configured NTP servers - which one am I on? (2026-09-28)', () => {
  const { summarizeSystemHealth } = require('../../src/cloud-gateway/pi-health');
  const THREE = ['ntp1.site.local', 'ntp2.site.local', '10.0.0.9'];
  const base = {
    cpu_temp_c: 45, ram_available_mb: 5300, ram_total_mb: 7600,
    disk: [{ path: '/', free_mb: 36600, total_mb: 58000, used_pct: 37 }],
    uptime_sec: 147600, load: { avg1: 1, avg5: 1, avg15: 1, cpus: 4 }, network: null,
  };
  const sum = (clock, synced = true) => summarizeSystemHealth({ ...base, clock_synced: synced, clock });

  test('the tile names the POSITION in the list, not just the server', () => {
    // With three configured, "3/3" says the first two are not answering - the
    // question an engineer actually has once a redundant list is in place.
    const s = sum({ server: '10.0.0.9', source: 'configured', configured: THREE, dhcp: [], rtc: false });
    assert.match(s.clock, /10\.0\.0\.9 \(configured 3\/3\)/);
  });

  test('falling through to the 2nd or 3rd does NOT warn', () => {
    // A redundant list is *designed* to be fallen through. Warning here would
    // fire on a correctly-working configuration, which is how banners get
    // ignored. The position on the detail line is the right weight.
    for (const server of THREE) {
      assert.deepEqual(sum({ server, source: 'configured', configured: THREE, dhcp: [], rtc: false }).warnings, []);
    }
  });

  test('a single configured server needs no position - it would always read 1/1', () => {
    const s = sum({ server: 'only.example', source: 'configured', configured: ['only.example'], dhcp: [], rtc: false });
    assert.match(s.clock, /only\.example \(configured\)/);
  });

  test('DHCP overriding all three IS warned about', () => {
    const s = sum({ server: '192.168.1.1', source: 'dhcp', configured: THREE, dhcp: ['192.168.1.1'], rtc: false });
    assert.ok(s.warnings.some((w) => /DHCP-supplied 192\.168\.1\.1/.test(w) && /overrides configured/.test(w)),
      s.warnings.join(' | '));
  });

  test('DHCP with NOTHING configured does not warn - there is nothing to override', () => {
    const s = sum({ server: '192.168.1.1', source: 'dhcp', configured: [], dhcp: ['192.168.1.1'], rtc: false });
    assert.deepEqual(s.warnings, []);
  });

  test('all three unreachable names all three in the banner', () => {
    const s = sum({ server: null, source: null, configured: THREE, dhcp: [], rtc: false }, false);
    assert.ok(s.warnings.some((w) => THREE.every((t) => w.includes(t))), s.warnings.join(' | '));
  });
});
