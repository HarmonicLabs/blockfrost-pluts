// import type { CanBeData, GenesisInfos, ISubmitTx, ITxRunnerProvider, IGetProtocolParameters } from "@harmoniclabs/plu-ts-offchain";
import type { CanBeData, GenesisInfos, ISubmitTx, ITxRunnerProvider, IGetProtocolParameters } from "@harmoniclabs/buildooor";
import { Hash32, Address, TxOutRef, Value, Script, ProtocolParameters, ITxOutRef, IUTxO, TxOutRefStr, isITxOutRef, isIUTxO, StakeAddress, AddressStr, Hash28, Tx, TxRedeemer, UTxO } from "@harmoniclabs/buildooor";

import { BlockfrostOptions } from "./BlockfrostOptions";
import { Data, dataFromCbor } from "@harmoniclabs/plutus-data";
import { Cbor, CborBytes } from "@harmoniclabs/cbor";
import { fromHex, toHex } from "@harmoniclabs/uint8array-utils";
import { blake2b_224 } from "@harmoniclabs/crypto";
import { adaptProtocolParams } from "./utils/adaptProtocolParams";
import { AddressInfos } from "./types/AddressInfos";
import { OgmiosRdmrExUnits, getRealTxRedeemers } from "./utils/evaluatePlutusCosts";
import { BlockInfos } from "./types/BlockInfos";

type CanResolveToUTxO = IUTxO | ITxOutRef | TxOutRefStr;

function forceTxOutRefStr( canResolve: CanResolveToUTxO ): TxOutRefStr
{
    if( typeof canResolve === "string" ) return canResolve;
    
    if( isIUTxO( canResolve ) ) canResolve = canResolve.utxoRef;

    if( canResolve instanceof TxOutRef ) return canResolve.toString();
    if( isITxOutRef( canResolve ) ) return `${canResolve.id.toString()}#${canResolve.index}`;

    console.error( canResolve );
    throw new Error('"forceTxOutRefStr" expects a "CanResolveToUTxO"');
}

export type PaginationOptions = {
    count?: number;
    page?: number;
    order?: 'asc' | 'desc';
};

const DEFAULT_PAGINATION_COUNT = 100;
const DEFAULT_PAGINATION_PAGE = 1;

export const defaultPaginationOpts: PaginationOptions = Object.freeze({
    count: DEFAULT_PAGINATION_COUNT,
    page: DEFAULT_PAGINATION_PAGE
});

export function paginationOptsToStr({ count, page, order }: PaginationOptions ): string
{
    let str = "";
    let hasAny = false;
    if( typeof count === "number" )
    {
        str += "?count=" + count.toString();
        hasAny = true;
    }
    if( typeof page === "number" )
    {
        str += hasAny ? "&" : "?";
        str += "page="+page.toString();
        hasAny = true;
    }
    if( order === "asc" || order === "desc" )
    {
        str += hasAny ? "&" : "?";
        str += "order="+order;
    }
    return str;
}

async function getUtxoFromBlockfrostJson(
    this: BlockfrostPluts,
    {
        address,
        tx_hash,
        output_index,
        amount,
        // block,
        data_hash,
        inline_datum,
        reference_script_hash,
    }: any): Promise<UTxO>
{
    const datum: Hash32 | Data | undefined = 
        inline_datum ? dataFromCbor( inline_datum ) :
        data_hash ? new Hash32( data_hash ) :
        undefined;
    
    const refScript: Script | undefined = (
        typeof reference_script_hash === "string" ?
        await this.resolveScriptHash( reference_script_hash ) :
        undefined
    );

    return new UTxO({
        utxoRef: {
            id: tx_hash,
            index: output_index
        },
        resolved: {
            address: Address.fromString( address ),
            value: Value.fromUnits( amount ),
            datum,
            refScript
        }
    });
}

export class BlockfrostPluts
    implements ITxRunnerProvider, ISubmitTx, IGetProtocolParameters
{
    readonly network: "mainnet" | "preview" | "preprod" | "sanchonet" | "testnet";
    readonly url: string;
    readonly projectId: string | undefined;

    constructor({ projectId, customBackend, network: explicitNetwork }: BlockfrostOptions )
    {
        const inferredNetwork = (
            projectId?.startsWith("mainnet") ? "mainnet" :
            projectId?.startsWith("preprod") ? "preprod" :
            projectId?.startsWith("preview") ? "preview" :
            projectId?.startsWith("sanchonet") ? "sanchonet" :
            projectId?.startsWith("testnet") ? "testnet" : ""
        );
        const network = explicitNetwork ?? inferredNetwork;
        if( !network ) throw new Error("blockfrost network not inferable; pass network or a projectId");
        if( projectId !== undefined && typeof projectId !== "string" ) throw new Error("blockfrost projectId not a string");
        if( customBackend !== undefined && typeof customBackend !== "string" ) throw new Error("blockfrost customBackend not a string");

        const url = customBackend ?? (
            network === "mainnet" ? "https://cardano-mainnet.blockfrost.io/api/v0" :
            network === "preprod" ? "https://cardano-preprod.blockfrost.io/api/v0" :
            network === "preview" ? "https://cardano-preview.blockfrost.io/api/v0" :
            network === "sanchonet" ? "https://cardano-sanchonet.blockfrost.io/api/v0" :
            network === "testnet" ? "https://cardano-preprod.blockfrost.io/api/v0" : ""
        );
        if( !url ) throw new Error("blockfrost backend URL missing");

        Object.defineProperties(
            this, {
                network : {
                    value: network,
                    writable: false,
                    enumerable: true,
                    configurable: false,
                },
                url: {
                    value: url,
                    writable: false,
                    enumerable: true,
                    configurable: false,
                },
                projectId: {
                    value: projectId,
                    writable: false,
                    enumerable: true,
                    configurable: false,
                }
            }
        );
    }

    /** @since 0.1.4 */
    async submitTx( tx: string | Tx ): Promise<string>
    {
        tx = typeof tx === "string" ? Tx.fromCbor( tx ) : tx; 
        const res = await fetch(`${this.url}/tx/submit`, {
            method: "POST",
            headers: {
                "Content-Type": "application/cbor",
                ...(this.projectId ? { "project_id": this.projectId } : {})
            },
            body: tx.toCbor().buffer as ArrayBuffer
        });
        if (!res.ok) throw new Error( res.statusText + await res.text() );
        return (tx as Tx).hash.toString();
    };

    /** @since 0.1.13 */
    async evaluatePlutusCosts( tx: string | Tx ): Promise<OgmiosRdmrExUnits[]>
    {
        tx = typeof tx === "string" ? Tx.fromCbor( tx ) : tx; 
        const res = await fetch(`${this.url}/utils/txs/evaluate`, {
            method: "POST",
            headers: {
                "Content-Type": "application/cbor",
                "Accept": "application/json",
                ...(this.projectId ? { "project_id": this.projectId } : {})
            },
            body: tx.toCbor().toString()
        });
        if (!res.ok) throw new Error( res.statusText + await res.text() );
        return getRealTxRedeemers( tx, await res.json() );
    };

    async get( url: string )
    {
        const res = await fetch(url, {
            headers: {
                ...(this.projectId ? { "project_id": this.projectId } : {})
            }
        });
        if (!res.ok) throw res.statusText + await res.text();
        return await res.json();
    }

    /** Paginate a Blockfrost list endpoint to completion. */
    private async getAll<T>( path: string ): Promise<T[]>
    {
        const out: T[] = [];
        const count = 100;
        for( let page = 1; page <= 1000; page++ )
        {
            const sep = path.includes("?") ? "&" : "?";
            const batch = await this.get(`${this.url}${path}${sep}count=${count}&page=${page}`) as unknown;
            if( !Array.isArray(batch) ) return [ batch as T ];
            out.push( ...(batch as T[]) );
            if( batch.length < count ) break;
        }
        return out;
    }

    /** @since 0.1.12 */
    getChainTip(): Promise<BlockInfos>
    {
        return this.get(`${this.url}/blocks/latest`);
    }
    
    /** @since 0.1.3 */
    async getGenesisInfos(): Promise<GenesisInfos>
    {
        const genesis = await this.get(`${this.url}/genesis`);
        return {
            slotLengthInMilliseconds: Number( genesis.slot_length ) * 1000,
            systemStartPOSIX: Number( genesis.system_start ) * 1000
        };
    }

    /** @since 0.1.1 */
    async epochsParameters( epoch_no: number ): Promise<ProtocolParameters>
    {
        return adaptProtocolParams( await this.get(`${this.url}/epochs/${epoch_no}/parameters`) )
    }

    /** Raw Blockfrost protocol-parameter JSON (the shape Gerolamo's ledger importer stores). */
    epochsParametersRaw( epoch_no: number ): Promise<any>
    {
        return this.get(`${this.url}/epochs/${epoch_no}/parameters`);
    }

    /** Raw latest protocol-parameter JSON. */
    epochsLatestParametersRaw(): Promise<any>
    {
        return this.get(`${this.url}/epochs/latest/parameters`);
    }

    /** Raw block JSON by hash. */
    blocks( hash: string ): Promise<any>
    {
        return this.get(`${this.url}/blocks/${hash}`);
    }

    /** All addresses touched by a block. */
    blocksAddressesAll( hash: string ): Promise<any[]>
    {
        return this.getAll<any>(`/blocks/${hash}/addresses`);
    }

    /** All stake entries for an epoch. */
    epochsStakesAll( epoch_no: number ): Promise<any[]>
    {
        return this.getAll<any>(`/epochs/${epoch_no}/stakes`);
    }

    /** All block hashes for an epoch. */
    epochsBlocksAll( epoch_no: number ): Promise<string[]>
    {
        return this.getAll<string>(`/epochs/${epoch_no}/blocks`);
    }

    /** All addresses controlled by a stake account. */
    accountsAddressesAll( stake_address: string ): Promise<any[]>
    {
        return this.getAll<any>(`/accounts/${stake_address}/addresses`);
    }

    /** All UTxOs of an address (raw Blockfrost output objects). */
    addressesUtxosAll( address: string ): Promise<any[]>
    {
        return this.getAll<any>(`/addresses/${address}/utxos`);
    }

    /** All registered pools. */
    poolsAll(): Promise<any[]>
    {
        return this.getAll<any>(`/pools`);
    }

    /** @since 0.1.1 */
    epochsLatestParameters(): Promise<ProtocolParameters>
    {
        return this.getProtocolParameters();
    }

    /** @since 0.1.0 */
    async getProtocolParameters(): Promise<ProtocolParameters>
    {
        return adaptProtocolParams( await this.get(`${this.url}/epochs/latest/parameters`) )
    }
    
    /** @since 0.1.0 */
    async resolveUtxos(utxos: any[]): Promise<any[]>
    {
        const refs = utxos.map( u => {
            const [ id, idx ] = forceTxOutRefStr( u ).split("#");

            return new TxOutRef({
                id,
                index: parseInt( idx )
            });
        });

        const txHashes = refs.map( ref => ref.id.toString() )
        // filter out replicates
        .filter( (h, i, thisArr) => thisArr.indexOf( h ) === i );

        const txns = await Promise.all(
            txHashes.map( h =>
                this.get(`${this.url}/txs/${h}/utxos`)
            )
        );

        return await Promise.all(
            refs.map(async ref => {

                const tx = txns.find( tx => tx.hash === ref.id.toString() );

                if( !tx ) throw new Error("unresolved utxo: " + ref.toString() );

                const resolved = tx.outputs.find( (out: any) => out.output_index === ref.index );

                if( !resolved ) throw new Error("unresolved utxo: " + ref.toString() );

                let refScript: Script | undefined =
                resolved.reference_script_hash ?
                await this.resolveScriptHash( resolved.reference_script_hash ) :
                undefined;
                
                return new UTxO({
                    utxoRef: ref,
                    resolved: {
                        address: Address.fromString( resolved.address ),
                        value: Value.fromUnits( resolved.amount ),
                        datum: resolved.inline_datum ? dataFromCbor( resolved.inline_datum ) :
                        resolved.data_hash ? new Hash32( resolved.data_hash ) :
                        undefined,
                        refScript
                    }
                })
            })
        );
    }

    /** @since 0.1.0 */
    resolveDatumHashes( hashes: any[] ): Promise<{ hash: string; datum: CanBeData; }[]>
    {
        return Promise.all(
            hashes.map( async h => {
                const hStr = h.toString();
                return {
                    hash: hStr,
                    datum: (await this.get(`${this.url}/scripts/datum/${hStr}`)).cbor
                };
            })
        );
    }

    /** @since 0.1.1 */
    addressesInfos( address: AddressStr | Address ): Promise<AddressInfos>
    {
        return this.addressInfos( address );
    }

    /** @since 0.1.1 */
    async addressInfos( address: AddressStr | Address ): Promise<AddressInfos>
    {
        const response = await this.get(`${this.url}/addresses/${address.toString()}`);
        const result = {} as AddressInfos;
        
        result.address = Address.fromString( response.address );
        result.totAmount = Value.fromUnits( response.amount );
        result.stakeAddress = response.stake_address ?
            StakeAddress.fromString( response.stake_address ) :
            undefined;
        result.type = response.type;
        result.script = response.script;

        return result;
    }

    /** @since 0.1.1 */
    async addressTotalAmount( address: AddressStr | Address ): Promise<Value>
    {
        return (await this.addressInfos(address)).totAmount;
    }

    async addressTxs( addr: AddressStr | Address ): Promise<Hash32[]>
    {
        const addrStr = addr.toString();
        const pastTxsObjs = await this.get(this.url + `/addresses/${addrStr}/transactions`);
        return (pastTxsObjs.map( (tx: any) => new Hash32( tx.tx_hash ) )).reverse();
    }

    /** @since 0.1.0 */
    addressesUtxos( address: AddressStr | Address, pagination?: PaginationOptions ): Promise<UTxO[]>
    {
        return this.addressUtxos( address, pagination );
    }

    async getUtxos( address: AddressStr | Address, pagination?: PaginationOptions ): Promise<UTxO[]>
    {
        return this.addressUtxos( address, pagination );
    }

    /** @since 0.3.0 */
    private async _addrUtxoQuery( baseUrl: string, pagination?: PaginationOptions ): Promise<UTxO[]>
    {
       const explicitPagination = !!pagination;

        pagination = explicitPagination ? {
            ...defaultPaginationOpts,
            ...pagination
        } : { ...defaultPaginationOpts };

        const countPerPage = pagination.count ?? DEFAULT_PAGINATION_COUNT;
        let page = pagination.page ?? DEFAULT_PAGINATION_PAGE;

        let _utxos: any[] = [];
        
        if( explicitPagination ) _utxos = _utxos.concat(
            await this.get(`${baseUrl}${paginationOptsToStr( pagination )}`)
        )
        else do {
            _utxos = _utxos.concat(
                await this.get(`${baseUrl}${paginationOptsToStr( pagination )}`)
            )
            page++;
            pagination.page = page;
        } while( _utxos.length === (countPerPage * (page - 1)) );

        return await Promise.all(
            _utxos.map( getUtxoFromBlockfrostJson.bind( this ) )
        );
    }

    /** @since 0.3.0 */
    async addressAssetUtxos( address: AddressStr | Address, assetUnit: string, pagination?: PaginationOptions ): Promise<UTxO[]>
    {
        address = address.toString() as AddressStr;
        const baseUrl = `${this.url}/addresses/${address}/utxos/${assetUnit}`;
        
        return this._addrUtxoQuery( baseUrl, pagination );
    }

    /**
     * @since 0.4.1
    **/
    async assetAddresses( assetUnit: string, pagination?: PaginationOptions ): Promise<AddrStrAndQuantity[]>
    {
        const baseUrl = `${this.url}/assets/${assetUnit}/addresses`;
        return this._addressesWithAssetQuery( baseUrl, pagination );
    }

    /**
     * @since 0.4.1
    **/
    async addressesWithAsset( assetUnit: string, pagination?: PaginationOptions ): Promise<AddrStrAndQuantity[]>
    {
        const baseUrl = `${this.url}/assets/${assetUnit}/addresses`;
        return this._addressesWithAssetQuery( baseUrl, pagination );
    }

    /**
     * @since 0.4.1
    **/
    private async _addressesWithAssetQuery( baseUrl: string, pagination?: PaginationOptions ): Promise<AddrStrAndQuantity[]>
    {
        const explicitPagination = !!pagination;

        pagination = explicitPagination ? {
            ...defaultPaginationOpts,
            ...pagination
        } : { ...defaultPaginationOpts };

        const countPerPage = pagination.count ?? DEFAULT_PAGINATION_COUNT;
        let page = pagination.page ?? DEFAULT_PAGINATION_PAGE;

        let _addrs: any[] = [];
        
        if( explicitPagination ) _addrs.push(
            ...(await this.get(`${baseUrl}${paginationOptsToStr( pagination )}`))
        );
        else do {
            _addrs.push(
                ...(await this.get(`${baseUrl}${paginationOptsToStr( pagination )}`))
            );
            page++;
            pagination.page = page;
        } while( _addrs.length === (countPerPage * (page - 1)) );

        return _addrs;
    }

    /**
     * @since 0.1.0
     * 
     * @version 0.3.0 adds default pagination and full query on missing pagination
    **/
    async addressUtxos( address: AddressStr | Address, pagination?: PaginationOptions ): Promise<UTxO[]>
    {
        address = address.toString() as AddressStr;
        const baseUrl = `${this.url}/addresses/${address}/utxos`;

        return this._addrUtxoQuery( baseUrl, pagination );
    };

    /** @since 0.1.0 */
    scriptsCbor( hash: string | Hash28 ): Promise<Script>
    {
        return this.resolveScriptHash( hash );
    }

    /**
     * @since 0.1.2
     * @version 0.3.2 adds support for plutus v3
     **/
    async resolveScriptHash( hash: string | Hash28 ): Promise<Script>
    {
        hash = hash.toString();
        const res = await this.get(`${this.url}/scripts/${hash}/cbor`);

        let script: Script | undefined;

        if( !res.cbor )
        {
            throw new Error(
                `unresolved reference script with hash "${hash}"`
            );
        }
        const cbor = Cbor.parse( res.cbor );
        const cborBytes = fromHex( res.cbor );

        if( cbor instanceof CborBytes )
        {
            const scriptCbor = cbor.bytes;

            const v1Hash = toHex(
                blake2b_224(
                    new Uint8Array(
                        [
                            0x01,
                            ...cborBytes
                        ]
                    )
                )
            );

            if( v1Hash === hash ) return Script.plutusV1(
                scriptCbor
            );

            const v2Hash = toHex(
                blake2b_224(
                    new Uint8Array(
                        [
                            0x02,
                            ...cborBytes
                        ]
                    )
                )
            );

            if( v2Hash === hash ) return Script.plutusV2(
                scriptCbor
            );

            return Script.plutusV3(
                scriptCbor
            );
        }
        else
        {
            script = new Script(
                "NativeScript",
                cborBytes
            );
        }

        return script;
    }
}

export interface AddrStrAndQuantity {
    address: AddressStr;
    quantity: `${bigint}`;
}