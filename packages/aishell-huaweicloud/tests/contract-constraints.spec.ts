/**
 * The two facts the compact contract has to carry, and the cut that keeps them.
 *
 * ## Why this file exists
 *
 * The catalogue's descriptions are two-row tables:
 *
 * ```
 * |参数名称:账户类型|
 * |参数说明:账户类型。查询跨度不能超过 1 年。|
 * ```
 *
 * `brief` took the first line of that, which is the *label* — so the contract
 * rendered `|参数名称:账户类型|` and cut off the sentence saying what the value
 * may be. A caller then learned the enum by sending a request and reading a 400.
 *
 * The enum is the one schema keyword that survives the compaction: a format or a
 * bound is derivable from the field or stated in the description, and a
 * `BALANCE_TYPE_DEBIT` is neither.
 */

import { describe, it, expect } from 'vitest'
import { contractFrom } from '../src/contract.ts'

/** BSS's 收支明细, whose description is the table that started this. */
function listBalanceTransactions(): unknown {
  return {
    name: 'ListBalanceTransactions',
    summary: '查询收支明细。',
    host: 'bss.myhuaweicloud.com',
    base_path: '/v2/',
    paths: {
      '/bills/transactions': {
        get: {
          parameters: [
            {
              name: 'account_type',
              in: 'query',
              required: true,
              type: 'string',
              description: '|参数名称:账户类型|\n|参数说明:账户类型。固定为 BALANCE_TYPE_DEBIT。|',
              enum: ['BALANCE_TYPE_DEBIT'],
            },
          ],
        },
      },
    },
  }
}

describe('contractFrom — what reaches the caller', () => {
  it('answers with the description row that states the constraint, not the label', () => {
    const param = contractFrom(listBalanceTransactions(), 'BSS', 'ListBalanceTransactions')
      .operations[0]?.requiredParams[0]
    // The label is the document's scaffolding; the sentence after it is what a
    // caller acts on.
    expect(param?.description).toBe('账户类型')
    expect(param?.description).not.toMatch(/参数说明|参数名称/u)
  })

  it('carries the enum, which no caller can derive', () => {
    const param = contractFrom(listBalanceTransactions(), 'BSS', 'ListBalanceTransactions')
      .operations[0]?.requiredParams[0]
    expect(param?.enum).toEqual(['BALANCE_TYPE_DEBIT'])
  })
})