import {
    BlobServiceClient,
    ContainerSASPermissions,
    RestError,
    SASProtocol,
    StorageSharedKeyCredential,
    generateBlobSASQueryParameters
} from '@azure/storage-blob';
import moment from 'moment';
import { DetectionAlreadyExists, InvalidStatusCode } from './exceptions';
import { CreateObjectParams, IBlobStorageService } from './blob-interface';
import { randomUUID } from 'crypto';
import { pipeline } from 'stream/promises';
import { createWriteStream } from 'fs';
import { unlink } from 'fs/promises';

export default class BlobStorageService implements IBlobStorageService {
    private blobServiceClient: BlobServiceClient;
    public readonly blobEndpoint: string;

    public constructor(connectionString: string) {
        if (!connectionString) {
            throw Error('Azure Storage connectionString not found');
        }

        this.blobServiceClient = BlobServiceClient.fromConnectionString(connectionString);
        const azureConfig: { AccountName?: string; BlobEndpoint?: string; } = {};

        const connectionStringProps = connectionString.split(';');
        for (const connectionStringProp of connectionStringProps) {
            const key = connectionStringProp.split('=')[0];
            if (key == 'BlobEndpoint' || key == 'AccountName') {
                azureConfig[key] = connectionStringProp.split('=')[1];
            }
        }

        if (azureConfig.BlobEndpoint) {
            this.blobEndpoint = azureConfig.BlobEndpoint;
        } else if (azureConfig.AccountName) {
            this.blobEndpoint = `https://${azureConfig.AccountName}.blob.core.windows.net`;
        } else {
            throw new Error('Couldn\'t resolve blobEndpoint');
        }

    }

    /**
     * create object can either receiver a `fileBuffer` or `filePath` to upload a file to azure blob
     * @returns the blobUrl for the created objected
     */
    public async createObject({
        containerName,
        objectName,
        fileBuffer,
        filePath,
        copyFromUrl,
        contentType,
        contentDisposition,
        ignoreIfAlreadyExists,
        forceContainerCreation,
        overwrite,
        maxMemoryUse,
    }: CreateObjectParams): Promise<string> {
        if (!ignoreIfAlreadyExists) {
            ignoreIfAlreadyExists = false;
        }

        if (!overwrite) {
            overwrite = false;
        }

        try {
            const containerClient = this.blobServiceClient.getContainerClient(containerName);
            const blobClient = containerClient.getBlockBlobClient(objectName);
            if (fileBuffer !== undefined) {
                await blobClient.uploadData(fileBuffer, {
                    blobHTTPHeaders: {
                        blobContentType: contentType,
                        blobContentDisposition: contentDisposition
                    },
                    ...(overwrite ? {} : {
                        conditions: {
                            ifNoneMatch: '*',
                        }
                    }),
                });
            } else if (filePath !== undefined) {
                await blobClient.uploadFile(filePath, {
                    blobHTTPHeaders: {
                        blobContentType: contentType,
                        blobContentDisposition: contentDisposition
                    },
                    ...(overwrite ? {} : {
                        conditions: {
                            ifNoneMatch: '*',
                        }
                    }),
                });
            } else if (copyFromUrl !== undefined) {
                maxMemoryUse = (maxMemoryUse ?? 8) * 1024 * 1024;
                const response = await fetch(copyFromUrl);
                if (response.status < 200 || response.status >= 300) {
                    throw new InvalidStatusCode(`${copyFromUrl} - returned status code: ${response.status}`);
                }
                const size = Number(response.headers.get('content-length') ?? 0);
                const originalContentDisposition = response.headers.get('content-disposition');
                const originalContentType = response.headers.get('content-type');

                contentType = contentType ?? originalContentType ?? undefined;
                contentDisposition = contentDisposition ?? originalContentDisposition ?? undefined;

                if (size > maxMemoryUse) {
                    const tempFile = `/tmp/${randomUUID()}`;
                    await pipeline(
                        response.body!,
                        createWriteStream(tempFile),
                    );

                    await blobClient.uploadFile(tempFile, {
                        blobHTTPHeaders: {
                            blobContentType: contentType,
                            blobContentDisposition: contentDisposition
                        },
                        ...(overwrite ? {} : {
                            conditions: {
                                ifNoneMatch: '*',
                            }
                        }),
                    });

                    await unlink(tempFile);

                } else {
                    const buffer = Buffer.from(
                        await response.arrayBuffer(),
                    );

                    await blobClient.uploadData(buffer, {
                        blobHTTPHeaders: {
                            blobContentType: contentType,
                            blobContentDisposition: contentDisposition
                        },
                        ...(overwrite ? {} : {
                            conditions: {
                                ifNoneMatch: '*',
                            }
                        }),
                    });
                }

            }

            return `${this.blobEndpoint}/${containerName}/${objectName}`;
        } catch (err) {
            if (err instanceof RestError && err.code == 'BlobAlreadyExists') {
                if (ignoreIfAlreadyExists) {
                    return `${this.blobEndpoint}/${containerName}/${objectName}`;
                } else {
                    throw new DetectionAlreadyExists('Blob already uploaded.');
                }
            } else if (err instanceof RestError && err.code == 'ContainerNotFound' && forceContainerCreation) {
                await this.createBucket(containerName);
                if (fileBuffer) {
                    return await this.createObject({ containerName, objectName, contentType, fileBuffer, ignoreIfAlreadyExists, forceContainerCreation: false });
                } else if (filePath) {
                    return await this.createObject({ containerName, objectName, contentType, filePath, ignoreIfAlreadyExists, forceContainerCreation: false });
                }
            }
            throw err;
        }
    }

    public async createBucket(containerName: string, isPublic = false) {
        try {
            const containerClient = this.blobServiceClient.getContainerClient(containerName);
            await this.blobServiceClient.setProperties({
                cors: [{
                    allowedHeaders: '*',
                    allowedMethods: 'POST,PUT,GET,HEAD,DELETE,OPTIONS,MERGE,PATCH',
                    allowedOrigins: '*',
                    exposedHeaders: '*',
                    maxAgeInSeconds: 0
                }]
            });
            await containerClient.create({
                access: isPublic ? 'container' : undefined,
            });
        } catch (err) {
            if (err instanceof RestError && err.code == 'ContainerAlreadyExists') {
                return;
            }
            throw err;
        }
    }

    public async generateSasTokenForBlob(containerName: string, blobName: string, millisecondsDuration = moment.duration(5, 'minutes').asMilliseconds(), ipAddress?: string) {
        const containerClient = this.blobServiceClient.getContainerClient(containerName);
        const startsOn = new Date();

        let protocol = SASProtocol.Https;

        if (new URL(this.blobEndpoint).protocol === 'http:') {
            protocol = SASProtocol.HttpsAndHttp;
        }

        // VPN clients reach same-region storage through an internal address, so a sip bound to their public IP never matches. For the IPs in SAS_UNRESTRICTED_IPS we drop the sip and cap the token life.
        const unrestricted = (process.env.SAS_UNRESTRICTED_IPS ?? '').split(',').map((ip) => ip.trim()).filter(Boolean);
        if (ipAddress && unrestricted.includes(ipAddress)) {
            ipAddress = undefined;
            millisecondsDuration = Math.min(millisecondsDuration, 60 * 1000);
        }

        let ipRange;
        if (ipAddress) {
            ipRange = {
                start: ipAddress,
                end: ipAddress,
            };
        }

        const sasToken = generateBlobSASQueryParameters({
            containerName,
            blobName,
            permissions: ContainerSASPermissions.parse('r'),
            startsOn: startsOn,
            expiresOn: new Date(startsOn.getTime() + millisecondsDuration),
            version: '2024-11-04',
            protocol,
            ipRange
        }, containerClient.credential as StorageSharedKeyCredential);

        return String(sasToken);
    }

    public getBlobName(blobUrl: string) {

        if (!blobUrl.startsWith(`${this.blobEndpoint}/`)) {
            throw new Error(`"${blobUrl}" is not a valid URL for "${this.blobEndpoint}".`);
        }

        const pathName = blobUrl.slice(this.blobEndpoint.length + 1);
        const firstSeparator = pathName.indexOf('/');

        return {
            blobName: pathName.slice(firstSeparator + 1),
            containerName: pathName.slice(0, firstSeparator)
        };
    }

    public generateBlobUrl({ containerName, objectName }: { containerName: string; objectName: string; }) {
        return `${this.blobEndpoint}/${containerName}/${objectName}`;
    }

    public async deleteBucket(containerName: string) {
        try {
            const containerClient = this.blobServiceClient.getContainerClient(containerName);
            await containerClient.delete();
        } catch (err) {
            if (err instanceof RestError && (err.code === 'ContainerNotFound' || err.statusCode === 404)) {
                return;
            }
            throw err;
        }
    }

    public async deleteObject(containerName: string, objectName: string) {
        const containerClient = this.blobServiceClient.getContainerClient(containerName);
        const blobClient = containerClient.getBlockBlobClient(objectName);
        await blobClient.deleteIfExists();
    }

    public async getObjectProperties(containerName: string, objectName: string) {
        const containerClient = this.blobServiceClient.getContainerClient(containerName);
        const blobClient = containerClient.getBlockBlobClient(objectName);
        const response = await blobClient.getProperties();

        return {
            contentType: response.contentType,
            contentLength: response.contentLength,
            lastModified: response.lastModified,
            etag: response.etag,
            metadata: response.metadata,
        };
    }
}
