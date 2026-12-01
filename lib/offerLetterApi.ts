import { apiClient } from "@/lib/api"
import { isPdfFile } from "@/lib/isPdfFile"
import {
  extractPostApprovalFulfillment as extractPafCanonical,
  isVirtualInspectionComplete,
  virtualInspectionCompletedAt,
} from "@/lib/postApprovalMortgage"
import type { ApiResponse, LoanWorkflowApplication } from "@/lib/services/accountService"

const MAX_OFFER_LETTER_BYTES = 10 * 1024 * 1024

export type OfferLetterInfo = {
  pdfUrl?: string
  pdfFileName?: string
  html?: string
  text?: string
  reference?: string
  offerValidUntil?: string
  signedPdfUrl?: string
  signedPdfFileName?: string
}

export type PostApprovalFulfillmentView = {
  status?: string
  offerSentAt?: string
  documentSource?: string
  documentUrl?: string
  currentWorkflowStepId?: string
  completedWorkflowSteps?: string[]
  /** Canonical: virtualInspection.completedAt */
  virtualInspectionCompletedAt?: string
}

export function extractOfferLetter(raw: Record<string, unknown> | null | undefined): OfferLetterInfo | null {
  if (!raw || typeof raw !== "object") return null
  const offerLetter = raw.offerLetter
  const paf = raw.postApprovalFulfillment
  const contract =
    paf && typeof paf === "object" ? (paf as Record<string, unknown>).contract : undefined

  const fromOffer =
    offerLetter && typeof offerLetter === "object" ? (offerLetter as Record<string, unknown>) : null
  const fromContract =
    contract && typeof contract === "object" ? (contract as Record<string, unknown>) : null

  const pdfUrl = String(fromOffer?.pdfUrl || fromContract?.documentUrl || "").trim()
  const pdfFileName = String(fromOffer?.pdfFileName || fromContract?.documentFileName || "").trim()
  if (!pdfUrl && !pdfFileName && !fromOffer) return null

  return {
    pdfUrl: pdfUrl || undefined,
    pdfFileName: pdfFileName || undefined,
    html: typeof fromOffer?.html === "string" ? fromOffer.html : undefined,
    text: typeof fromOffer?.text === "string" ? fromOffer.text : undefined,
    reference: typeof fromOffer?.reference === "string" ? fromOffer.reference : undefined,
    offerValidUntil:
      typeof fromOffer?.offerValidUntil === "string" ? fromOffer.offerValidUntil : undefined,
    signedPdfUrl: typeof fromOffer?.signedPdfUrl === "string" ? fromOffer.signedPdfUrl : undefined,
    signedPdfFileName:
      typeof fromOffer?.signedPdfFileName === "string" ? fromOffer.signedPdfFileName : undefined,
  }
}

export function extractPostApprovalFulfillment(
  raw: Record<string, unknown> | null | undefined,
): PostApprovalFulfillmentView | null {
  if (!raw || typeof raw !== "object") return null
  const paf = raw.postApprovalFulfillment
  if (!paf || typeof paf !== "object") return null
  const pafObj = paf as Record<string, unknown>
  const offer = pafObj.offer && typeof pafObj.offer === "object" ? (pafObj.offer as Record<string, unknown>) : null
  const contract =
    pafObj.contract && typeof pafObj.contract === "object"
      ? (pafObj.contract as Record<string, unknown>)
      : null

  return {
    status: typeof pafObj.status === "string" ? pafObj.status : undefined,
    offerSentAt: typeof offer?.sentAt === "string" ? offer.sentAt : undefined,
    documentSource: typeof contract?.documentSource === "string" ? contract.documentSource : undefined,
    documentUrl: typeof contract?.documentUrl === "string" ? contract.documentUrl : undefined,
    currentWorkflowStepId:
      typeof pafObj.currentWorkflowStepId === "string" ? pafObj.currentWorkflowStepId : undefined,
    completedWorkflowSteps: Array.isArray(pafObj.completedWorkflowSteps)
      ? pafObj.completedWorkflowSteps.map((s) => String(s))
      : undefined,
    virtualInspectionCompletedAt: virtualInspectionCompletedAt(
      extractPafCanonical(raw as Record<string, unknown>),
    ),
  }
}

/** "Offer-Pending" / "offer pending" → "offer_pending" — the same normalisation the step thread uses. */
const norm = (v: unknown) =>
  String(v ?? "")
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_")

/** Fulfilment states where the letter can still be chosen or replaced (blank = the API sent no fulfilment record, common for loans). */
const LETTER_OPEN_PAF = new Set(["", "offer_pending", "offer_sent", "pending", "approved", "awaiting_offer", "awaiting_acceptance"])

/** Past approval, by the same signals the step thread uses to put the loan on "Accept offer". */
function isPastApproval(workflowStatus: string, status: string, pafStatus: string): boolean {
  return (
    workflowStatus === "approved" ||
    workflowStatus === "offer_sent" ||
    workflowStatus.includes("offer") ||
    workflowStatus.includes("awaiting_acceptance") ||
    status === "approved" ||
    pafStatus === "offer_pending" ||
    pafStatus === "offer_sent"
  )
}

/**
 * True while the merchant can generate or upload (or replace) the offer letter: the application is
 * approved and the applicant hasn't accepted, declined or been disbursed yet. Matches the step
 * thread, so whenever "Accept offer" shows as in progress the letter actions are available.
 *
 * History: until 29 Jul (aebc265) this was looser; it then required `loanWorkflowStatus ===
 * "approved"` AND `postApprovalFulfillment.status === "offer_pending"` exactly, which hid the
 * actions for approved loans without a fulfilment record or with another status (e.g. offer_sent).
 */
export function isAwaitingOfferLetterChoice(raw: Record<string, unknown> | null | undefined): boolean {
  if (!raw) return false
  const workflowStatus = norm(raw.loanWorkflowStatus)
  const status = norm(raw.status)
  const productType = String(raw.productType || "").trim().toUpperCase()
  const fulfillment = extractPostApprovalFulfillment(raw)
  const pafStatus = norm(fulfillment?.status)

  if (productType && productType !== "LOAN" && productType !== "MORTGAGE") return false
  if (isTerminalWorkflow(workflowStatus, pafStatus)) return false
  if (raw.offerAcceptedAt || raw.offerDeclinedAt) return false
  if (!LETTER_OPEN_PAF.has(pafStatus)) return false
  if (!isPastApproval(workflowStatus, status, pafStatus)) return false

  if (productType === "MORTGAGE") {
    const stepId = norm(fulfillment?.currentWorkflowStepId)
    if (stepId && stepId !== "offer_letter") return false
    if (!stepId && !isVirtualInspectionComplete(extractPafCanonical(raw))) return false
  }

  return true
}

export function canGenerateOfferLetter(raw: Record<string, unknown> | null | undefined): boolean {
  return isAwaitingOfferLetterChoice(raw)
}

export function canUploadOfferLetterChoice(raw: Record<string, unknown> | null | undefined): boolean {
  return isAwaitingOfferLetterChoice(raw)
}

function isTerminalWorkflow(workflowStatus: string, pafStatus: string): boolean {
  const tokens = ["disbursed", "completed", "declined", "cancelled", "canceled", "rejected", "failed", "blacklisted"]
  return tokens.some((t) => workflowStatus.includes(t) || pafStatus.includes(t))
}

/**
 * @deprecated Prefer canUploadOfferLetterChoice — letter may only be chosen once (until sentAt).
 * Kept for callers that only need a boolean "letter UI relevant".
 */
export function canMerchantUploadOfferLetter(raw: Record<string, unknown> | null | undefined): boolean {
  return canUploadOfferLetterChoice(raw)
}

/** Why letter actions are blocked — for UI copy when choice is unavailable. */
export function merchantOfferLetterUploadBlockReason(
  raw: Record<string, unknown> | null | undefined,
): string | null {
  if (!raw) return null
  if (isAwaitingOfferLetterChoice(raw)) return null

  const workflowStatus = norm(raw.loanWorkflowStatus)
  const status = norm(raw.status)
  const fulfillment = extractPostApprovalFulfillment(raw)
  const pafStatus = norm(fulfillment?.status)

  if (isTerminalWorkflow(workflowStatus, pafStatus)) {
    return "This application is closed — the offer letter can no longer be changed."
  }
  if (pafStatus === "offer_accepted" || raw.offerAcceptedAt) {
    return "The applicant has accepted the offer — the letter can no longer be changed."
  }
  if (!isPastApproval(workflowStatus, status, pafStatus)) {
    return "Approve the application on Pending approval first, then choose the offer letter here."
  }
  if (String(raw.productType || "").toUpperCase() === "MORTGAGE") {
    const stepId = norm(fulfillment?.currentWorkflowStepId)
    if (stepId === "virtual_tour" || stepId === "virtual_inspection" || !stepId) {
      return "Wait for the applicant to finish the virtual inspection before sending an offer letter."
    }
    if (stepId !== "offer_letter") {
      return "Offer letter actions are only available on the offer letter step."
    }
  }
  return `Offer letter actions aren't available in this state (${pafStatus || workflowStatus || "unknown"}).`
}

export async function generateOfferLetter(
  applicationId: string,
): Promise<ApiResponse<LoanWorkflowApplication>> {
  try {
    const response = await apiClient.post<ApiResponse<LoanWorkflowApplication> & { message?: string }>(
      `/v1/products/applications/${encodeURIComponent(applicationId)}/loan-workflow/offer-letter/generate`,
      {},
      { timeout: 120_000 },
    )
    const result = response.data
    if (response.status >= 400 || result?.success === false) {
      return {
        success: false,
        error: result?.error || result?.message || "Failed to generate offer letter",
      }
    }
    return result
  } catch (error: unknown) {
    const ax = error as { response?: { data?: { error?: string; message?: string } } }
    return {
      success: false,
      error:
        ax.response?.data?.error ||
        ax.response?.data?.message ||
        (error instanceof Error ? error.message : "Failed to generate offer letter"),
    }
  }
}

export async function uploadOfferLetter(
  applicationId: string,
  file: File,
): Promise<ApiResponse<LoanWorkflowApplication>> {
  if (!isPdfFile(file)) {
    return { success: false, error: "Offer letter must be a PDF file" }
  }
  if (file.size > MAX_OFFER_LETTER_BYTES) {
    return { success: false, error: "Offer letter must be 10 MB or smaller" }
  }

  const form = new FormData()
  form.append("file", file)

  try {
    // Use axios apiClient so FormData strips JSON Content-Type (multipart boundary intact)
    const response = await apiClient.post<ApiResponse<LoanWorkflowApplication> & { message?: string }>(
      `/v1/products/applications/${encodeURIComponent(applicationId)}/loan-workflow/offer-letter`,
      form,
      { timeout: 120_000 },
    )
    const result = response.data
    if (response.status >= 400 || result?.success === false) {
      return {
        success: false,
        error: result?.error || result?.message || "Failed to upload offer letter",
      }
    }
    return result
  } catch (error: unknown) {
    const ax = error as { response?: { data?: { error?: string; message?: string } } }
    return {
      success: false,
      error:
        ax.response?.data?.error ||
        ax.response?.data?.message ||
        (error instanceof Error ? error.message : "Failed to upload offer letter"),
    }
  }
}
