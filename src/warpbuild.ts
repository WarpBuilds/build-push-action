import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {exec} from 'child_process';
import {promisify} from 'util';
import {v4 as uuidv4} from 'uuid';
import * as core from '@actions/core';

const execAsync = promisify(exec);

interface BuilderConfig {
  profileNames: string;
  apiKey?: string;
  timeout?: number;
}

interface BuilderInstance {
  id: string;
  request_id: string;
  arch: string;
  metadata: {
    host: string;
    ca: string;
    client_cert: string;
    client_key: string;
  };
  status: string;
}

interface AssignBuilderResponse {
  builder_instances: BuilderInstance[];
}

type BuilderDetailsResponse = BuilderInstance;

interface CleanupState {
  builderName: string;
  idempotencyKey: string;
  builderInstances: BuilderInstance[];
  certDirs: string[];
}

export class WarpBuildApiError extends Error {
  public readonly statusCode?: number;
  public readonly retryable: boolean;

  constructor(message: string, options: {statusCode?: number; retryable: boolean; cause?: unknown}) {
    super(message, options.cause !== undefined ? {cause: options.cause} : undefined);
    this.name = 'WarpBuildApiError';
    this.statusCode = options.statusCode;
    this.retryable = options.retryable;
  }
}

function isRetryableHttpStatus(statusCode: number): boolean {
  return statusCode === 409 || statusCode === 429 || (statusCode >= 500 && statusCode !== 501 && statusCode !== 505);
}

async function readErrorMessage(response: Response, fallback = 'Unknown error'): Promise<{message: string; data: unknown}> {
  const data = await response.json().catch(() => ({message: fallback}));
  if (data && typeof data === 'object') {
    const record = data as {description?: unknown; message?: unknown};
    if (typeof record.description === 'string' && record.description.trim()) {
      return {message: record.description, data};
    }
    if (typeof record.message === 'string' && record.message.trim()) {
      return {message: record.message, data};
    }
  }
  return {message: fallback, data};
}

function parseRetryAfterMs(headerValue: string | null): number | null {
  if (!headerValue) {
    return null;
  }

  const trimmed = headerValue.trim();
  if (!trimmed) {
    return null;
  }

  if (/^\d+$/.test(trimmed)) {
    return Number(trimmed) * 1000;
  }

  if (typeof Date.parse === 'function') {
    const parsedTime = Date.parse(trimmed);
    if (!Number.isNaN(parsedTime)) {
      return Math.max(0, parsedTime - Date.now());
    }
  }

  return null;
}

export class WarpBuildRemoteBuilders {
  private readonly profileNames: string[];
  private readonly apiKey?: string;
  private readonly timeout: number;
  private readonly isWarpBuildRunner: boolean;
  private readonly apiDomain: string;
  private scriptStartTime: number;
  private builderName: string;
  private idempotencyKey: string;
  private builderInstances: BuilderInstance[] = [];
  private certDirs: string[] = [];
  private assignmentPromise: Promise<void> | null = null;
  private assignmentCancelled = false;
  private sleepAbortController: AbortController | null = null;

  constructor(config: BuilderConfig) {
    this.profileNames = (config.profileNames || '')
      .split(',')
      .map(profile => profile.trim())
      .filter(Boolean);
    this.apiKey = config.apiKey;
    this.timeout = config.timeout || 600000; // Default timeout 600 seconds
    this.scriptStartTime = Date.now();
    this.apiDomain = process.env.WARPBUILD_API_DOMAIN || 'https://api.warpbuild.com';
    this.isWarpBuildRunner = this.determineRunnerType();
    // Example output: lq1cr8p2n5x7d3fy
    this.idempotencyKey = uuidv4().replace(/-/g, '').substring(0, 16);
    this.builderName = `builder-${this.idempotencyKey}`;

    core.debug(`API domain: ${this.apiDomain}`);
    core.debug(`Is WarpBuild runner: ${this.isWarpBuildRunner}`);
    core.debug(`Builder name: ${this.builderName}`);

    this.validateInputs();
  }

  /**
   * Get the builder name
   */
  public getBuilderName(): string {
    return this.builderName;
  }

  /**
   * Get certificate directories
   */
  public getCertDirs(): string[] {
    return this.certDirs;
  }

  /**
   * Save cleanup state to GitHub Actions state
   */
  public saveState(): void {
    const state: CleanupState = {
      builderName: this.builderName,
      idempotencyKey: this.idempotencyKey,
      builderInstances: this.builderInstances,
      certDirs: this.certDirs
    };

    core.saveState('warpbuild-state', JSON.stringify(state));
    core.debug(`Saved cleanup state: ${JSON.stringify(state)}`);
  }

  public loadState(): void {
    const stateStr = core.getState('warpbuild-state');
    if (stateStr) {
      const state = JSON.parse(stateStr) as CleanupState;
      this.builderName = state.builderName;
      this.idempotencyKey = state.idempotencyKey;
      this.builderInstances = state.builderInstances;
      this.certDirs = state.certDirs;
      core.debug(`Loaded cleanup state: ${JSON.stringify(state)}`);
    } else {
      core.debug('No cleanup state found');
    }
  }

  /**
   * Get request context from github action job environment variables
   *
   * @returns {Object}
   */
  public getRequestContext() {
    return {
      runner_name: process.env.RUNNER_NAME,
      github_job_id: process.env.GITHUB_JOB,
      run_id: process.env.GITHUB_RUN_ID,
      run_attempt: process.env.GITHUB_RUN_ATTEMPT,
      repo: process.env.GITHUB_REPOSITORY
    };
  }

  /**
   * Check if required tools are available
   */
  public async checkRequiredTools(): Promise<void> {
    await core.group(`Checking required tools`, async () => {
      try {
        await execAsync('which jq');
        core.debug('âœ“ jq is installed');
      } catch {
        throw new Error('jq is not installed. Please install jq to use this action.');
      }

      try {
        await execAsync('which curl');
        core.debug('âœ“ curl is installed');
      } catch {
        throw new Error('curl is not installed. Please install curl to use this action.');
      }
    });
  }

  /**
   * Start the builder assignment process
   * This method can be called separately and other tasks can run in parallel
   */
  public assignBuilder(): Promise<void> {
    if (!this.assignmentPromise) {
      this.assignmentCancelled = false;
      // Store the promise so that setupBuilders() can wait for it if needed
      this.assignmentPromise = this._assignBuilder();
      // Assignment can fail while main.ts performs parallel Docker checks.
      // Observe it immediately; setupBuilders() still awaits the original promise.
      this.assignmentPromise.catch(() => {});
    }
    return this.assignmentPromise;
  }

  /**
   * Stop further assignment retry attempts when the caller aborts before setupBuilders().
   * Awaits any in-flight request so an already-allocated remote builder still saves cleanup state.
   */
  public async cancelAssignment(): Promise<void> {
    this.assignmentCancelled = true;
    this.sleepAbortController?.abort();
    if (this.assignmentPromise) {
      await this.assignmentPromise.catch(() => {});
    }
  }

  /**
   * Sleep for the given duration unless assignment has been cancelled
   */
  private async sleep(ms: number): Promise<boolean> {
    if (this.assignmentCancelled) {
      return false;
    }

    const controller = new AbortController();
    this.sleepAbortController = controller;

    return await new Promise<boolean>(resolve => {
      const onAbort = () => {
        clearTimeout(timer);
        if (this.sleepAbortController === controller) {
          this.sleepAbortController = null;
        }
        resolve(false);
      };

      const timer = setTimeout(() => {
        controller.signal.removeEventListener('abort', onAbort);
        if (this.sleepAbortController === controller) {
          this.sleepAbortController = null;
        }
        resolve(!this.assignmentCancelled);
      }, ms);

      controller.signal.addEventListener('abort', onAbort, {once: true});
    });
  }

  /**
   * Internal implementation of the builder assignment process
   */
  private async _assignBuilder(): Promise<void> {
    const assignBuilderEndpoint = `${this.apiDomain}/api/v1/builders/assign`;
    let retryCount = 0;
    const staticWait = 10000; // 10 seconds

    await core.group(`Assigning WarpBuild builders for profile ${this.profileNames}`, async () => {
      for (const profileName of this.profileNames) {
        if (this.assignmentCancelled) {
          throw new WarpBuildApiError('Builder assignment cancelled', {retryable: false});
        }

        core.info(`Assigning builder for profile ${profileName}`);
        while (!this.assignmentCancelled && this.checkGlobalTimeoutNotExceeded()) {
          retryCount++;

          try {
            core.info(`Making API request to assign builder (attempt ${retryCount})...`);

            const authHeader = this.isWarpBuildRunner ? `Bearer ${process.env.WARPBUILD_RUNNER_VERIFICATION_TOKEN}` : `Bearer ${this.apiKey}`;

            const response = await fetch(assignBuilderEndpoint, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Authorization: authHeader
              },
              body: JSON.stringify({profile_name: profileName.trim(), request_metadata: this.getRequestContext(), external_unique_id: this.idempotencyKey})
            });

            if (!response.ok) {
              const statusCode = response.status;
              const {message, data: errorData} = await readErrorMessage(response, 'Unknown error');

              // Determine if we should retry based on status code
              if (isRetryableHttpStatus(statusCode)) {
                core.warning(`${message === 'Unknown error' ? 'Assign builder failed' : message}`);
                const retryAfterMs = statusCode === 429 || statusCode === 503 ? parseRetryAfterMs(response.headers?.get('retry-after') ?? null) : null;
                if (retryAfterMs !== null) {
                  const remainingMs = this.timeout - (Date.now() - this.scriptStartTime);
                  if (retryAfterMs > remainingMs) {
                    core.warning(`Retry-After (${retryAfterMs}ms) exceeds remaining timeout (${Math.max(0, remainingMs)}ms)`);
                    break;
                  }
                }
                const waitMs = retryAfterMs ?? staticWait;
                core.info(`Waiting ${waitMs / 1000} seconds before next attempt...`);
                if (!(await this.sleep(waitMs))) {
                  break;
                }
                continue;
              }

              // Not a retriable error
              core.debug(`Error data: ${JSON.stringify(errorData)}`);
              throw new WarpBuildApiError(`HTTP ${statusCode}: ${message}`, {
                statusCode,
                retryable: false
              });
            }

            let data: AssignBuilderResponse;
            try {
              data = (await response.json()) as AssignBuilderResponse;
            } catch (parseError) {
              // The server already responded 2xx; retrying could duplicate allocations if not deduplicated.
              throw new WarpBuildApiError(`HTTP ${response.status}: Failed to parse builder assignment response; a builder may have been assigned remotely`, {
                statusCode: response.status,
                retryable: false,
                cause: parseError
              });
            }

            if (!data || !Array.isArray(data.builder_instances) || data.builder_instances.length === 0) {
              throw new WarpBuildApiError('No builder instances assigned', {
                statusCode: response.status,
                retryable: false
              });
            }

            core.info(`âœ“ Successfully assigned ${data.builder_instances.length} builder(s) after ${retryCount} attempts`);
            this.builderInstances = data.builder_instances;
            this.saveState();
            return;
          } catch (error) {
            if (error instanceof WarpBuildApiError && !error.retryable) {
              throw error; // Re-throw non-retriable errors
            }

            if (this.assignmentCancelled) {
              break;
            }

            core.warning(`Request error: ${error}`);
            core.info(`Waiting ${staticWait / 1000} seconds before next attempt...`);
            if (!(await this.sleep(staticWait))) {
              break;
            }
          }
        }

        if (this.assignmentCancelled) {
          throw new WarpBuildApiError('Builder assignment cancelled', {retryable: false});
        }

        //Reset script start time after each profile
        this.scriptStartTime = Date.now();
        core.info(`Timeout reached for profile ${profileName}`);
      }

      throw new Error('Exceeded global timeout waiting for builder assignment for all profiles');
    });
  }

  /**
   * Set up all builders
   * This can be called separately after assignBuilder has started
   */
  public async setupBuilders(): Promise<void> {
    // Wait for any ongoing assignment to complete first
    if (this.assignmentPromise) {
      await this.assignmentPromise;
    }

    if (!this.isAssigned()) {
      throw new Error('No builder instances assigned. Call assignBuilder() first.');
    }

    // Setup nodes sequentially to avoid race conditions
    for (let i = 0; i < this.builderInstances.length; i++) {
      await this.setupBuildxNode(i, this.builderInstances[i].id);
    }
  }

  /**
   * Check if builders have been assigned
   */
  public isAssigned(): boolean {
    return this.builderInstances.length > 0;
  }

  /**
   * Get the assigned builder count
   */
  public getBuilderCount(): number {
    return this.builderInstances.length;
  }

  /**
   * Get the assigned builder IDs
   */
  public getBuilderIds(): string[] {
    return this.builderInstances.map(instance => instance.id);
  }

  /**
   * Check if global timeout has not been exceeded
   */
  private checkGlobalTimeoutNotExceeded(): boolean {
    const currentTime = Date.now();
    const totalElapsed = currentTime - this.scriptStartTime;

    if (totalElapsed > this.timeout) {
      core.warning(`Global script timeout of ${this.timeout}ms exceeded after ${totalElapsed}ms`);
      return false;
    }

    return true;
  }

  /**
   * Validate required inputs
   */
  private validateInputs(): void {
    if (this.profileNames.length === 0) {
      throw new Error('Profile name is required');
    }

    if (!this.isWarpBuildRunner && !this.apiKey) {
      throw new Error('API key is required for non-WarpBuild runners');
    }
  }

  /**
   * Wait for builder details to be ready
   */
  private async waitForBuilderDetails(builderId: string): Promise<BuilderDetailsResponse> {
    const builderDetailsEndpoint = `${this.apiDomain}/api/v1/builders/${builderId}/details`;
    const authHeader = this.isWarpBuildRunner ? `Bearer ${process.env.WARPBUILD_RUNNER_VERIFICATION_TOKEN}` : `Bearer ${this.apiKey}`;

    while (this.checkGlobalTimeoutNotExceeded()) {
      try {
        const response = await fetch(builderDetailsEndpoint, {
          headers: {Authorization: authHeader}
        });

        if (!response.ok) {
          const statusCode = response.status;
          const {message} = await readErrorMessage(response, 'Unknown error');
          if (!isRetryableHttpStatus(statusCode)) {
            throw new WarpBuildApiError(`HTTP ${statusCode}: ${message}`, {
              statusCode,
              retryable: false
            });
          }
          throw new Error(message);
        }

        const details = (await response.json()) as BuilderDetailsResponse;

        if (details.status === 'ready') {
          if (!details.metadata?.host) {
            throw new WarpBuildApiError(`Builder ${builderId} is ready but host information is missing`, {
              retryable: false
            });
          }

          core.debug(`Builder ${builderId} is ready`);
          return details;
        } else if (details.status === 'failed') {
          throw new WarpBuildApiError(`Builder ${builderId} failed to initialize`, {
            retryable: false
          });
        }

        core.debug(`Builder ${builderId} status: ${details.status}. Waiting...`);
      } catch (error) {
        if (error instanceof WarpBuildApiError && !error.retryable) {
          throw error;
        }
        core.warning(`Error getting builder details: ${error}`);
      }

      // Wait before retrying
      await new Promise(resolve => setTimeout(resolve, 2000));
    }

    throw new Error(`Builder ${builderId} not ready after timeout`);
  }

  /**
   * Check if Docker port is available using curl
   */
  private async checkDockerEndpoint(host: string, certDir: string): Promise<boolean> {
    try {
      const tcpPrefix = 'tcp://';
      const serverInfo = host.startsWith(tcpPrefix) ? host.substring(tcpPrefix.length) : host;
      const [serverIp, serverPortStr] = serverInfo.split(':');
      const serverPort = serverPortStr ? parseInt(serverPortStr, 10) : 2376; // Default Docker TLS port

      core.debug(`Testing connection to Docker API at ${serverIp}:${serverPort}`);

      // Use curl directly to test the connection
      const curlCommand = `curl --connect-timeout 5 --max-time 10 --cacert "${certDir}/ca.pem" --cert "${certDir}/cert.pem" --key "${certDir}/key.pem" -s "https://${serverIp}:${serverPort}/version"`;

      const result = await execAsync(curlCommand);
      core.debug(result.stdout);
      return true;
    } catch (error) {
      core.debug(`Docker endpoint check error: ${error.message}`);
      return false;
    }
  }

  /**
   * Wait for Docker endpoint to be available
   */
  private async waitForDockerEndpoint(host: string, certDir: string): Promise<void> {
    const tcpPrefix = 'tcp://';
    const serverInfo = host.startsWith(tcpPrefix) ? host.substring(tcpPrefix.length) : host;
    const [serverIp, serverPortStr] = serverInfo.split(':');
    const serverPort = serverPortStr ? parseInt(serverPortStr, 10) : 2376;

    core.info(`Waiting for Docker endpoint at ${serverIp}:${serverPort}...`);

    while (this.checkGlobalTimeoutNotExceeded()) {
      if (await this.checkDockerEndpoint(host, certDir)) {
        core.info(`Docker endpoint at ${serverIp}:${serverPort} is available`);
        return;
      }

      core.debug(`Docker endpoint not available yet. Retrying...`);
      await new Promise(resolve => setTimeout(resolve, 2000));
    }

    throw new Error('Docker endpoint not available after timeout');
  }

  /**
   * Create certificates for a builder node
   */
  private setupCertificates(builderId: string, ca: string, cert: string, key: string): string {
    // Create cert directory
    const homeDir = os.homedir();
    const certDir = path.join(homeDir, '.warpbuild', 'buildkit', this.builderName, builderId);
    fs.mkdirSync(certDir, {recursive: true});
    this.certDirs.push(certDir);

    // Write certificates
    fs.writeFileSync(path.join(certDir, 'ca.pem'), ca);
    fs.writeFileSync(path.join(certDir, 'cert.pem'), cert);
    fs.writeFileSync(path.join(certDir, 'key.pem'), key);

    // Verify certificate files were created properly
    const files = ['ca.pem', 'cert.pem', 'key.pem'];
    for (const file of files) {
      const filePath = path.join(certDir, file);
      const fileStats = fs.statSync(filePath);
      if (fileStats.size === 0) {
        throw new Error(`Failed to write certificate file ${file} for builder ${builderId}`);
      }
    }

    return certDir;
  }

  /**
   * Set up a buildx node using direct docker commands
   */
  private async setupBuildxNode(index: number, builderId: string): Promise<void> {
    await core.group(`Setting up builder node ${index} (ID: ${builderId})`, async () => {
      // Wait for builder details
      core.info(`Waiting for builder ${builderId} to be ready...`);
      const details = await this.waitForBuilderDetails(builderId);
      core.info(`Builder ${builderId} is ready`);

      // Extract information
      const builderHost = details.metadata.host;
      const builderCa = details.metadata.ca;
      const builderClientCert = details.metadata.client_cert;
      const builderClientKey = details.metadata.client_key;
      let builderPlatforms = details.arch;

      // Format the platform with "linux/" prefix if needed
      if (builderPlatforms && !builderPlatforms.includes('linux/')) {
        builderPlatforms = builderPlatforms
          .split(',')
          .map(platform => `linux/${platform}`)
          .join(',');
      }

      // Setup certificates
      core.info(`Setting up certificates for builder ${builderId}`);
      const certDir = this.setupCertificates(builderId, builderCa, builderClientCert, builderClientKey);

      // Wait for Docker endpoint to be available
      await this.waitForDockerEndpoint(builderHost, certDir);

      // Set up Docker buildx using direct commands
      const isFirstNode = index === 0;

      try {
        if (isFirstNode) {
          // First node - create a new builder
          core.info(`Creating buildx builder with name ${this.builderName}`);
          const buildxCreateCmd = `docker buildx create --name "${this.builderName}" --node "${builderId}" --driver remote --driver-opt "cacert=${certDir}/ca.pem" --driver-opt "cert=${certDir}/cert.pem" --driver-opt "key=${certDir}/key.pem" --platform "${builderPlatforms}" --use tcp://${builderHost}`;

          const createResult = await execAsync(buildxCreateCmd);
          core.debug(createResult.stdout);
          if (createResult.stderr) {
            core.warning(createResult.stderr);
          }

          core.info(`Builder ${this.builderName} created successfully`);
        } else {
          // Append this node to the existing builder
          core.info(`Appending node ${builderId} to builder ${this.builderName}`);
          const buildxAppendCmd = `docker buildx create --name "${this.builderName}" --append --node "${builderId}" --driver remote --driver-opt "cacert=${certDir}/ca.pem" --driver-opt "cert=${certDir}/cert.pem" --driver-opt "key=${certDir}/key.pem" --platform "${builderPlatforms}" --use tcp://${builderHost}`;

          const appendResult = await execAsync(buildxAppendCmd);
          core.debug(appendResult.stdout);
          if (appendResult.stderr) {
            core.warning(appendResult.stderr);
          }

          core.info(`Node ${builderId} appended to builder ${this.builderName}`);
        }
      } catch (error) {
        throw new Error(`Failed to setup buildx node: ${error.message}`);
      }
    });
  }

  /**
   * Determine the runner type
   */
  private determineRunnerType(): boolean {
    return Boolean(process.env.WARPBUILD_RUNNER_VERIFICATION_TOKEN);
  }

  public async removeBuilderConfiguration(): Promise<void> {
    await execAsync(`docker buildx rm ${this.builderName} --force`).catch(error => {
      core.warning(`Failed to remove Docker buildx builder: ${error.message}`);
    });
  }

  public async removeBuilderInstances(): Promise<void> {
    for (const builderInstance of this.builderInstances) {
      let retryCount = 0;
      const maxRetries = 2;

      while (retryCount <= maxRetries) {
        try {
          core.info(`Removing builder instance ${builderInstance.id} request ${builderInstance.request_id}${retryCount > 0 ? ` (retry ${retryCount})` : ''}`);
          const removeBuilderEndpoint = `${this.apiDomain}/api/v1/builder-session-requests/complete`;
          const authHeader = this.isWarpBuildRunner ? `Bearer ${process.env.WARPBUILD_RUNNER_VERIFICATION_TOKEN}` : `Bearer ${this.apiKey}`;

          const response = await fetch(removeBuilderEndpoint, {
            method: 'POST',
            headers: {Authorization: authHeader},
            body: JSON.stringify({request_id: builderInstance.request_id, external_unique_id: this.idempotencyKey})
          });

          if (!response.ok) {
            const errorData = await response.json().catch(() => ({message: 'Unknown error'}));
            throw new Error(`Failed to remove builder instance: ${errorData.description || errorData.message || 'Unknown error'}`);
          }

          core.info(`Builder instance ${builderInstance.id} removed successfully`);
          break; // Success, exit retry loop
        } catch (error) {
          retryCount++;
          if (retryCount > maxRetries) {
            core.warning(`Failed to remove builder request ${builderInstance.request_id} after ${maxRetries + 1} attempts: ${error.message}`);
          } else {
            core.warning(`Failed to remove builder request ${builderInstance.request_id} (attempt ${retryCount}), retrying...`);
            // Wait a bit before retrying
            await new Promise(resolve => setTimeout(resolve, 2000));
          }
        }
      }
    }
  }

  public async removeCertDirs(): Promise<void> {
    for (const certDir of this.certDirs) {
      try {
        if (fs.existsSync(certDir)) {
          core.info(`Removing certificate directory: ${certDir}`);
          fs.rmSync(certDir, {recursive: true, force: true});
        }
      } catch (error) {
        core.warning(`Failed to remove certificate directory: ${error.message}`);
      }
    }
  }
}
