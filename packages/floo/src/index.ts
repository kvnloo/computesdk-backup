/**
 * floo provider for ComputeSDK, on floo's Node client (npm `floo-sandbox`).
 *
 * floo's client takes Modal's names (`apps.fromName`, `images.fromRegistry`, `sandboxes.create`,
 * `sb.exec`, `sb.filesystem.*`, volumes), so this maps the same way `@computesdk/modal` does, with
 * floo's differences:
 *
 * - Sizes are fixed: small 1 vCPU / 512 MiB, medium 2 / 2048, large 4 / 4096, xlarge 8 / 16384.
 *   A request runs on the smallest size that holds it; one larger than xlarge is refused.
 * - `create` refuses options it does not know, so only floo's own are passed on.
 * - Sandboxes are persistent by default (`persistent: false` turns it off): a persistent sandbox
 *   keeps what runs in it between commands, can pause and resume, and lives a day at most.
 * - Pause and resume are floo's `experimentalPause` / `experimentalResume`, offered on the
 *   handle `getInstance()` returns as `pause()` / `resume()`.
 */
import { defineProvider, isValidInstanceSizeShape, resolveVolumeRef, isUnifiedVolumeMounts, withVolumeSettle } from '@computesdk/provider';
import { FlooClient, NotFoundError, SandboxFilesystemNotFoundError } from 'floo-sandbox';
import { createHash } from 'node:crypto';

export interface FlooConfig {
  /** floo API key; defaults to FLOO_API_KEY. */
  apiKey?: string;
  /** floo API base URL; defaults to FLOO_API_URL, then https://api.getfloo.com. */
  apiUrl?: string;
  /** Org to act in, for a key that can reach more than one; defaults to FLOO_ORG_ID. */
  orgId?: string;
  /** The floo app sandboxes run under; defaults to FLOO_APP_NAME, then a name derived from the org or key. */
  appName?: string;
  /** Sandbox lifetime in ms when the caller gives none (default 15 minutes). */
  timeout?: number;
  /** Create persistent sandboxes (default true). */
  persistent?: boolean;
}

const env = (key: string): string | undefined =>
  (typeof process !== 'undefined' ? process.env?.[key] : undefined) || undefined;

export const FLOO_API_URL = 'https://api.getfloo.com';
/** The default image's base: Node 22 with git, curl and openssl. */
export const DEFAULT_IMAGE = 'node:22';
/**
 * What the default image adds to `node:22`: iptables, ip and fusermount, and Docker (the
 * static 27.4.1 release, with wrappers that start dockerd on the first `docker` call). These are
 * the steps of floo's own default image, which every floo host builds before it takes
 * sandboxes, so a create from it builds nothing. Change them only with floo's.
 */
export const DEFAULT_IMAGE_SETUP = [
  "RUN apt-get update",
  "RUN apt-get install -y iptables iproute2 fuse3 curl ca-certificates",
  "RUN curl -fsSLo /tmp/docker.tgz https://download.docker.com/linux/static/stable/x86_64/docker-27.4.1.tgz && echo '9dc39fa726db525f22bd6861308a09f6c31a14de3e512ba1576a329b833798f5  /tmp/docker.tgz' | sha256sum -c - && tar -xzf /tmp/docker.tgz -C /usr/local/bin --strip-components=1 && rm /tmp/docker.tgz",
  "RUN mkdir -p /usr/local/libexec/floo && mv /usr/local/bin/dockerd /usr/local/bin/docker /usr/local/libexec/floo/",
  "RUN echo IyEvYmluL3NoCnNldCAtZQphZ2VudD0iSU5QVVQgISAtaSBldGgwIC1wIHRjcCAtLWRwb3J0IDcwNzAgLWogRFJPUCIKaXB0YWJsZXMgLXcgLUMgJGFnZW50IDI+L2Rldi9udWxsIHx8IGlwdGFibGVzIC13IC1JICRhZ2VudApzdG9yZT0vcHJvYy8xL3Jvb3QvcnVuL2Rpc2svZmxvby92YXIvbGliL2RvY2tlcgpta2RpciAtcCAiJHN0b3JlIiAvdmFyL2xpYi9kb2NrZXIKbW91bnRwb2ludCAtcSAvdmFyL2xpYi9kb2NrZXIgfHwgbW91bnQgLS1iaW5kICIkc3RvcmUiIC92YXIvbGliL2RvY2tlcgppZiBbICEgLWUgL2V0Yy9kb2NrZXIvZGFlbW9uLmpzb24gXTsgdGhlbgogIG10dT0kKGNhdCAvc3lzL2NsYXNzL25ldC9ldGgwL210dSkKICBicmlkZ2U9IntcImNvbS5kb2NrZXIubmV0d29yay5kcml2ZXIubXR1XCI6XCIkbXR1XCJ9IgogIG1rZGlyIC1wIC9ldGMvZG9ja2VyCiAgZWNobyAie1wiZmVhdHVyZXNcIjp7XCJjb250YWluZXJkLXNuYXBzaG90dGVyXCI6ZmFsc2V9LFwibXR1XCI6JG10dSwiXAoiXCJkZWZhdWx0LW5ldHdvcmstb3B0c1wiOntcImJyaWRnZVwiOiRicmlkZ2V9fSIgPi9ldGMvZG9ja2VyL2RhZW1vbi5qc29uCmZpCnJlYWw9L3Vzci9sb2NhbC9saWJleGVjL2Zsb28vZG9ja2VyZApyb290PSQoYXdrICcvIC0gb3ZlcmxheSBvdmVybGF5IC8ge3ByaW50ICQ1OyBleGl0fScgL3Byb2MvMS9tb3VudGluZm8pCmlubmVyPSd1bW91bnQgLWwgLy5mbG9vLW1hY2hpbmUgJiYgcm1kaXIgLy5mbG9vLW1hY2hpbmU7IGV4ZWMgIiQwIiAiJEAiJwpleGVjIGNocm9vdCAvcHJvYy8xL3Jvb3QgdW5zaGFyZSAtLW1vdW50IC0tcHJvcGFnYXRpb24gcHJpdmF0ZSAtLSAvYmluL3NoIC1jICcKICBjZCAiJDEiICYmIG1rZGlyIC1wIC5mbG9vLW1hY2hpbmUgJiYgcGl2b3Rfcm9vdCAuIC5mbG9vLW1hY2hpbmUgJiYKICBzaGlmdCAmJiBleGVjIC91c3Ivc2Jpbi9jaHJvb3QgLiAvYmluL3NoIC1jICIkMCIgIiRAIgonICIkaW5uZXIiICIkcm9vdCIgIiRyZWFsIiAiJEAiCg== | base64 -d >/usr/local/bin/dockerd",
  "RUN echo IyEvYmluL3NoCnJlYWw9L3Vzci9sb2NhbC9saWJleGVjL2Zsb28vZG9ja2VyCmlmIFsgIiQoaWQgLXUpIiA9IDAgXSAmJiAhICIkcmVhbCIgaW5mbyA+L2Rldi9udWxsIDI+JjE7IHRoZW4KICBwaWQ9JChjYXQgL3Zhci9ydW4vZG9ja2VyLnBpZCAyPi9kZXYvbnVsbCkKICBpZiAhIHsgWyAtbiAiJHBpZCIgXSAmJiBraWxsIC0wICIkcGlkIiAyPi9kZXYvbnVsbDsgfTsgdGhlbgogICAgc2V0c2lkIC91c3IvbG9jYWwvYmluL2RvY2tlcmQgPC9kZXYvbnVsbCA+Pi92YXIvbG9nL2RvY2tlcmQubG9nIDI+JjEgJgogIGZpCiAgaT0wCiAgdW50aWwgIiRyZWFsIiBpbmZvID4vZGV2L251bGwgMj4mMTsgZG8KICAgIGk9JCgoaSArIDEpKQogICAgaWYgWyAiJGkiIC1nZSAzMDAgXTsgdGhlbgogICAgICBlY2hvICJkb2NrZXI6IGRvY2tlcmQgZGlkIG5vdCBzdGFydCBpbiAzMCBzLCBzZWUgL3Zhci9sb2cvZG9ja2VyZC5sb2ciID4mMgogICAgICBleGl0IDEKICAgIGZpCiAgICBzbGVlcCAwLjEKICBkb25lCmZpCmV4ZWMgIiRyZWFsIiAiJEAiCg== | base64 -d >/usr/local/bin/docker",
  "RUN chmod 755 /usr/local/bin/dockerd /usr/local/bin/docker",
];
const DEFAULT_TIMEOUT_MS = 15 * 60_000;

/**
 * Longest a floo sandbox can live on Pro, Team and Enterprise: floo refuses a create `timeout` above 86400 s ("timeout must
 * be a positive number of seconds, 86400 at most"). A persistent sandbox (the default here) is
 * given that day by floo-sandbox whatever `timeout` says; one made with `persistent: false`, or
 * from a preset, ends at its `timeout` (15 minutes when none is given). There is no API to move
 * a running sandbox's deadline, so none is declared extendable.
 */
export const FLOO_MAX_LIFETIME_MS = 86_400_000;
/** Starter sandboxes live an hour at most (https://getfloo.com/docs/guides/sandboxes). */
export const FLOO_STARTER_MAX_LIFETIME_MS = 3_600_000;
export const flooLifetime = {
  maxMs: FLOO_STARTER_MAX_LIFETIME_MS,
  maxMsByPlan: { starter: FLOO_STARTER_MAX_LIFETIME_MS, pro: FLOO_MAX_LIFETIME_MS, team: FLOO_MAX_LIFETIME_MS, enterprise: FLOO_MAX_LIFETIME_MS },
} as const;

/**
 * One foreground command: floo-sandbox sends an exec `timeout` only when the caller passes one
 * (`Sandbox.exec`: `params.timeoutMs ? ... : null`), and with none the command runs until it
 * ends. floo documents no exec time limit of its own, and a command ends with its sandbox,
 * whose lifetime is declared above. So the command limit is unknown.
 */
export const flooCommandLimit = { unknown: true } as const;

/** floo app names are unique across floo, not per org, so the default name carries a short
 *  digest of the org (or of the key, when no org is given). */
const APP_NAME_PREFIX = 'computesdk';
function defaultAppName(config: FlooConfig): string {
  const named = config.appName ?? env('FLOO_APP_NAME');
  if (named) return named;
  const owner = config.orgId ?? env('FLOO_ORG_ID') ?? config.apiKey ?? env('FLOO_API_KEY');
  if (!owner) return APP_NAME_PREFIX;
  return `${APP_NAME_PREFIX}-${createHash('sha256').update(owner).digest('hex').slice(0, 8)}`;
}

/** floo's sizes, smallest first: vCPUs, memory MiB, disk MiB. */
export const FLOO_SIZES = [
  { name: 'small', vcpus: 1, memoryMiB: 512, diskMiB: 4096 },
  { name: 'medium', vcpus: 2, memoryMiB: 2048, diskMiB: 8192 },
  { name: 'large', vcpus: 4, memoryMiB: 4096, diskMiB: 16384 },
  { name: 'xlarge', vcpus: 8, memoryMiB: 16384, diskMiB: 32768 },
] as const;
const LARGEST = FLOO_SIZES[FLOO_SIZES.length - 1];

/** Sandboxes this process paused and has not resumed: floo's client has no status call, and a
 *  paused sandbox reads as running to `poll`. */
const PAUSED = new WeakSet<object>();

/** The options floo's `sandboxes.create` takes. */
const FLOO_CREATE_KEYS = [
  'cpu', 'cpuLimit', 'memoryMiB', 'memoryLimitMiB', 'command', 'secrets', 'blockNetwork',
  'outboundCidrAllowlist', 'outboundDomainAllowlist', 'experimentalEnableSnapshot',
  'experimentalPersistent', 'encryptedPorts', 'experimentalOptions',
] as const;

interface Shared {
  _getClient: () => FlooClient;
  _getApp: () => Promise<any>;
  _imageCache: Map<string, Promise<any>>;
}

const sharedByKey = new Map<string, Shared>();

/** Ids of memory snapshots this process took: `create` restores these, not images. */
const memorySnapshots = new Set<string>();

/** The sandboxes this process made, by id, until destroyed: a later call by id (destroy, snapshot,
 *  getById) uses the handle it already has instead of asking floo for the sandbox again. */
const madeHere = new Map<string, any>();
function made(sandbox: any): { instance: any; instanceId: string } {
  madeHere.set(sandbox.sandboxId, sandbox);
  return { instance: sandbox, instanceId: sandbox.sandboxId };
}
async function sandboxById(config: any, sandboxId: string): Promise<any> {
  return madeHere.get(sandboxId) ?? config._getClient().sandboxes.fromId(sandboxId);
}

function sharedResources(config: FlooConfig, appName: string): Shared {
  const key = JSON.stringify([config.apiKey, config.apiUrl, config.orgId, appName]);
  const existing = sharedByKey.get(key);
  if (existing) return existing;
  // Made on first use: FlooClient refuses to start without a key, and a provider is often built
  // before its key is checked.
  let client: FlooClient | undefined;
  const getClient = (): FlooClient => (client ??= new FlooClient({ apiKey: config.apiKey, apiUrl: config.apiUrl, orgId: config.orgId }));
  let appPromise: Promise<any> | undefined;
  const getApp = (): Promise<any> => {
    appPromise ??= getClient().apps.fromName(appName, { createIfMissing: true }).catch((error: unknown) => {
      appPromise = undefined;
      throw error;
    });
    return appPromise;
  };
  const shared: Shared = { _getClient: getClient, _getApp: getApp, _imageCache: new Map() };
  sharedByKey.set(key, shared);
  return shared;
}

/** Docker's daemon config for a `preset: 'docker'` sandbox: MTU 1400, below the host network's
 *  1460, so HTTPS from containers does not stall; and the classic snapshotter. */
const DOCKER_DAEMON_JSON = JSON.stringify({
  features: { 'containerd-snapshotter': false },
  mtu: 1400,
  'default-network-opts': { bridge: { 'com.docker.network.driver.mtu': '1400' } },
});

/** How long a preset create is made again while floo says its host restarts, and how often. */
export const RESTARTS_WITHIN_MS = 300_000;
export const RESTARTS_RETRY_MS = 5_000;

/** Whether floo did not make a call because the sandbox's host restarts (its 503). */
function restarting(status: number, body: any): boolean {
  return status === 503 && body?.detail?.code === 'SANDBOX_HOST_RESTARTING';
}

/** Create from an image preset (e.g. `docker`) through floo's REST API, which floo-sandbox does
 *  not expose yet. The size is the smallest that holds the request, medium at least (presets need
 *  it); the machine stays attached for the sandbox's life, so a daemon a command starts keeps
 *  running. */
async function createFromPreset(config: any, options: any, preset: string): Promise<any> {
  const cpu = Number(options.cpu ?? 0);
  const mem = Number(options.memoryMiB ?? 0);
  const fit = FLOO_SIZES.find((s) => s.vcpus >= Math.max(cpu, 2) && s.memoryMiB >= Math.max(mem, 2048)) ?? LARGEST;
  const timeoutS = Math.min(86400, Math.ceil((options.timeout ?? config.timeout ?? DEFAULT_TIMEOUT_MS) / 1000));
  const orgId = config.orgId ?? env('FLOO_ORG_ID');
  const url = `${(config.apiUrl ?? env('FLOO_API_URL') ?? FLOO_API_URL).replace(/\/+$/, '')}/v1/orgs/sandboxes`;
  const send = () => fetch(url, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${config.apiKey ?? env('FLOO_API_KEY')}`,
      'content-type': 'application/json',
      ...(orgId ? { 'X-Floo-Org-Id': orgId } : {}),
    },
    body: JSON.stringify({
      app: config.appName, preset, size: fit.name, timeout: timeoutS, keep_warm: timeoutS,
      ...(options.envs && Object.keys(options.envs).length > 0 ? { env: options.envs } : {}),
    }),
  });
  // floo answers 503 SANDBOX_HOST_RESTARTING for a create it did not make while its host restarts
  // for a release or builds the preset's image. floo-sandbox makes such a call again for up to
  // 5 minutes; so does this.
  const began = Date.now();
  let response = await send();
  let body: any = await response.json().catch(() => ({}));
  while (restarting(response.status, body) && Date.now() - began < RESTARTS_WITHIN_MS) {
    await new Promise((resolve) => setTimeout(resolve, RESTARTS_RETRY_MS));
    response = await send();
    body = await response.json().catch(() => ({}));
  }
  if (!response.ok) throw new Error(`floo preset create ${response.status}: ${JSON.stringify(body).slice(0, 300)}`);
  const sandbox = await config._getClient().sandboxes.fromId(body?.data?.id ?? body?.id);
  if (preset === 'docker') {
    const proc = await sandbox.exec(['sh', '-c', `mkdir -p /etc/docker && printf '%s' '${DOCKER_DAEMON_JSON}' > /etc/docker/daemon.json`]);
    const code = await proc.wait();
    if (code !== 0) throw new Error(`writing /etc/docker/daemon.json exited ${code}`);
  }
  return sandbox;
}

/** A snapshot's id is floo's image id; anything else is a registry tag. */
function looksLikeImageId(source: string): boolean {
  return !source.includes(':') && !source.includes('/');
}

/** `sandboxes.create` builds and caches a registry image server-side on first use. */
async function loadImage(client: FlooClient, source: string | undefined): Promise<any> {
  return source && looksLikeImageId(source)
    ? client.images.fromId(source)
    : source
      ? client.images.fromRegistry(source)
      : client.images.fromRegistry(DEFAULT_IMAGE).dockerfileCommands(DEFAULT_IMAGE_SETUP);
}

/** The directory a command starts in, probed once per sandbox, so `writeFile('a.txt')` and
 *  `cat a.txt` agree. */
const workdirs = new WeakMap<object, Promise<string>>();
function workdirOf(sandbox: any, runCommand: (s: any, c: string) => Promise<any>): Promise<string> {
  let probe = workdirs.get(sandbox);
  if (!probe) {
    probe = runCommand(sandbox, 'pwd').then((result: any) => {
      const dir = String(result.stdout ?? '').trim();
      if (result.exitCode === 0 && dir.startsWith('/')) return dir;
      workdirs.delete(sandbox); // probe again next time rather than pin the fallback
      return '/';
    });
    workdirs.set(sandbox, probe);
    probe.catch(() => workdirs.delete(sandbox));
  }
  return probe;
}

async function resolvePath(sandbox: any, path: string, runCommand: (s: any, c: string) => Promise<any>): Promise<string> {
  const combined = path.startsWith('/') ? path : `${await workdirOf(sandbox, runCommand)}/${path}`;
  return '/' + combined.split('/').filter((s) => s !== '' && s !== '.').join('/');
}

/** The handle `getInstance()` gives: floo's sandbox, with pause/resume under the usual names. */
function handleOf(sandbox: any) {
  return {
    sandbox,
    sandboxId: sandbox.sandboxId,
    pause: async () => { await sandbox.experimentalPause(); PAUSED.add(sandbox); },
    resume: async () => { await sandbox.experimentalResume(); PAUSED.delete(sandbox); },
  };
}

const _floo = defineProvider<any, any>({
  name: 'floo',
  // A standard class runs on the smallest floo size that is a valid shape for it: vCPU in the
  // class and RAM at or above its floor. floo's sizes are CPU-heavy, so only xl fits today.
  sizes: (_config: any, profile: any) => {
    const fit = FLOO_SIZES.find((s) => s.memoryMiB >= profile.memoryMiB && isValidInstanceSizeShape(profile, { vcpus: s.vcpus, memoryMiB: s.memoryMiB }));
    if (!fit) {
      return {
        status: 'unsupported',
        reason: `floo has no size with ${profile.vcpus} vCPU and ${profile.memoryMiB} MiB; its sizes are 1/512, 2/2048, 4/4096 and 8/16384 (vCPU/MiB)`,
      };
    }
    return {
      status: 'supported',
      nativeOptions: { cpu: fit.vcpus, memoryMiB: fit.memoryMiB },
      resolved: { vcpus: fit.vcpus, memoryMiB: fit.memoryMiB, diskMiB: fit.diskMiB },
    };
  },
  methods: {
    instances: {
      lifetime: flooLifetime,
      commandLimit: flooCommandLimit,
      create: async (config: any, options: any = {}) => {
        const client: FlooClient = config._getClient();
        const { timeout, envs, name, templateId, snapshotId, image: imageTag, volumes, preset } = options;
        if (snapshotId && memorySnapshots.has(snapshotId)) {
          // A restore keeps the snapshot's image, env, network and timeout; floo takes nothing else.
          const snapshot = await client.sandboxSnapshots.fromId(snapshotId);
          return made(await client.sandboxes.experimentalFromSnapshot(snapshot));
        }
        const app = await config._getApp();
        if (preset && !snapshotId) {
          return made(await createFromPreset(config, options, preset));
        }
        const source: string | undefined = snapshotId || templateId || imageTag;
        // The default image is not bare `node:22`, so it caches apart from an explicit one.
        const cacheKey = source ?? '';
        let image = config._imageCache.get(cacheKey);
        if (!image) {
          image = loadImage(client, source);
          config._imageCache.set(cacheKey, image);
          image.catch(() => config._imageCache.delete(cacheKey));
        }
        const params: Record<string, any> = {};
        for (const key of FLOO_CREATE_KEYS) if (options[key] !== undefined) params[key] = options[key];
        // ComputeSDK's `ports` are the ports `getUrl` serves: floo tunnels them as encryptedPorts.
        // floo refuses tunnels on a sandbox made for memory snapshots, so those get none.
        if (Array.isArray(options.ports) && options.ports.length > 0 && params.encryptedPorts === undefined && !params.experimentalEnableSnapshot) {
          params.encryptedPorts = options.ports;
        }
        const persistent = config.persistent ?? true;
        if (persistent && params.experimentalPersistent === undefined && !params.command) params.experimentalPersistent = true;
        // `persistent: true` on create asks for a sandbox that can pause. A persistent sandbox
        // takes no memory snapshot, so the snapshot flag goes.
        if (options.persistent === true) {
          params.experimentalPersistent = true;
          delete params.experimentalEnableSnapshot;
        }
        params.timeoutMs = timeout ?? config.timeout ?? DEFAULT_TIMEOUT_MS;
        if (envs && Object.keys(envs).length > 0) params.env = envs;
        if (name) params.name = name;
        if (isUnifiedVolumeMounts(volumes)) {
          const map: Record<string, any> = {};
          for (const m of volumes) {
            const ref = resolveVolumeRef(m.volume);
            map[m.mountPath] = ref.native ?? await client.volumes.fromName((ref.name ?? ref.id)!, { createIfMissing: true });
          }
          params.volumes = map;
        }
        return made(await client.sandboxes.create(app, await image, params));
      },
      getById: async (config: any, sandboxId: string) => {
        try {
          return { instance: await sandboxById(config, sandboxId), instanceId: sandboxId };
        } catch (error) {
          if (error instanceof NotFoundError) return null;
          throw error;
        }
      },
      // The provider's own sandboxes: those of its floo app that have not finished, newest first.
      list: async (config: any) => {
        const app = await config._getApp();
        const found = [];
        for await (const sandbox of config._getClient().sandboxes.list({ appId: app.appId })) {
          found.push({ instance: sandbox, instanceId: sandbox.sandboxId });
        }
        return found;
      },
      destroy: async (config: any, sandboxId: string) => {
        try {
          await (await sandboxById(config, sandboxId)).terminate();
        } catch (error) {
          if (!(error instanceof NotFoundError)) throw error;
        }
        madeHere.delete(sandboxId);
      },
      // A command that runs and exits nonzero returns its exit code; a failed API call throws.
      runCommand: async (sandbox: any, command: string, options: any = {}) => {
        const start = Date.now();
        let full = command;
        if (options.background) full = `nohup sh -c '${full.replace(/'/g, `'\\''`)}' > /dev/null 2>&1 &`;
        const proc = await sandbox.exec(['sh', '-c', full], {
          ...(options.cwd ? { workdir: options.cwd } : {}),
          ...(options.env && Object.keys(options.env).length > 0 ? { env: Object.fromEntries(Object.entries(options.env).map(([k, v]) => [k, String(v)])) } : {}),
          ...(options.timeout ? { timeoutMs: options.timeout } : {}),
        });
        const [stdout, stderr, exitCode] = await Promise.all([proc.stdout.readText(), proc.stderr.readText(), proc.wait()]);
        // floo reports a command its timeout stopped as -1; ComputeSDK's convention is 124.
        return { stdout, stderr, exitCode: exitCode === -1 ? 124 : exitCode, durationMs: Date.now() - start };
      },
      getInfo: async (sandbox: any) => {
        let status = PAUSED.has(sandbox) ? 'paused' : 'running';
        if (status === 'running') {
          try {
            const code = await sandbox.poll();
            if (code !== null) status = code === 0 ? 'stopped' : 'error';
          } catch { /* poll failing leaves it reported as running */ }
        }
        return { id: sandbox.sandboxId, provider: 'floo', status, createdAt: new Date(), timeout: DEFAULT_TIMEOUT_MS, metadata: {} };
      },
      getUrl: async (sandbox: any, options: { port: number; protocol?: string }) => {
        const tunnels = await sandbox.tunnels();
        const tunnel = tunnels[options.port];
        if (!tunnel) throw new Error(`No tunnel for port ${options.port}: create the sandbox with it in ports`);
        return tunnel.url;
      },
      filesystem: {
        readFile: async (sandbox: any, path: string, run: any) => sandbox.filesystem.readText(await resolvePath(sandbox, path, run)),
        writeFile: async (sandbox: any, path: string, content: string, run: any) =>
          sandbox.filesystem.writeText(content, await resolvePath(sandbox, path, run)),
        mkdir: async (sandbox: any, path: string, run: any) =>
          sandbox.filesystem.makeDirectory(await resolvePath(sandbox, path, run), { createParents: true }),
        readdir: async (sandbox: any, path: string, run: any) => {
          const entries = await sandbox.filesystem.listFiles(await resolvePath(sandbox, path, run));
          return entries.map((e: any) => ({
            name: e.name,
            type: e.type === 'directory' ? 'directory' : 'file',
            size: e.size,
            modified: new Date((e.modifiedTime ?? 0) * 1000),
          }));
        },
        exists: async (sandbox: any, path: string, run: any) => {
          try {
            await sandbox.filesystem.stat(await resolvePath(sandbox, path, run));
            return true;
          } catch (error) {
            if (error instanceof SandboxFilesystemNotFoundError) return false;
            throw error;
          }
        },
        remove: async (sandbox: any, path: string, run: any) => {
          if (path.split('/').every((s) => s === '' || s === '.')) throw new Error(`remove: refusing ambiguous path ${JSON.stringify(path)}`);
          try {
            await sandbox.filesystem.remove(await resolvePath(sandbox, path, run), { recursive: true });
          } catch (error) {
            if (!(error instanceof SandboxFilesystemNotFoundError)) throw error;
          }
        },
      },
      getInstance: (sandbox: any) => handleOf(sandbox),
    },
    // ComputeSDK's snapshot suites snapshot a live source and need what runs in it to go on, so
    // they map to floo's memory snapshot (`experimentalSnapshot`). floo's filesystem snapshot
    // stops the source's machine instead.
    snapshot: {
      create: async (config: any, sandboxId: string) => {
        const snapshot = await (await sandboxById(config, sandboxId)).experimentalSnapshot();
        memorySnapshots.add(snapshot.snapshotId);
        return { id: snapshot.snapshotId, snapshot, provider: 'floo', createdAt: new Date() };
      },
      list: async () => [],
      // floo's client has no delete for a memory snapshot; it expires by itself.
      delete: async (_config: any, snapshotId: string) => {
        memorySnapshots.delete(snapshotId);
      },
      capabilities: {
        scope: 'rootfs',
        memory: true,
        source: 'kept',
        destroysSource: false,
        fork: true,
        // floo takes no memory snapshot of a persistent sandbox.
        createOptions: { experimentalEnableSnapshot: true, experimentalPersistent: false },
      },
    },
    volume: {
      create: async (config: any, options: { name: string }) => {
        const volume = await config._getClient().volumes.fromName(options.name, { createIfMissing: true });
        return { name: options.name, native: volume };
      },
      get: async (config: any, name: string) => {
        try {
          return { name, native: await config._getClient().volumes.fromName(name) };
        } catch (error) {
          if (error instanceof NotFoundError) return null;
          throw error;
        }
      },
      delete: async (config: any, name: string) => {
        await withVolumeSettle(() => config._getClient().volumes.delete(name, { allowMissing: true }));
      },
    },
  },
} as any);

export function floo(config: FlooConfig = {}) {
  const resolved: FlooConfig = {
    ...config,
    apiKey: config.apiKey ?? env('FLOO_API_KEY'),
    apiUrl: config.apiUrl ?? env('FLOO_API_URL'),
    orgId: config.orgId ?? env('FLOO_ORG_ID'),
  };
  const appName = defaultAppName(resolved);
  return (_floo as any)({ ...resolved, appName, ...sharedResources(resolved, appName) });
}
