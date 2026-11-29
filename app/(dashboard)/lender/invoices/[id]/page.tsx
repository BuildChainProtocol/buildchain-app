import Link from 'next/link'
import { ArrowLeft } from 'lucide-react'
import InvoiceView from '@/components/shared/InvoiceView'

export default async function LenderInvoicePage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  return (
    <div>
      <Link href="/lender/funding" data-noprint className="inline-flex items-center gap-1.5 text-sm mb-4 underline" style={{ color: 'var(--bc-blue)' }}>
        <ArrowLeft size={14} /> Back to Funding
      </Link>
      <InvoiceView id={id} />
    </div>
  )
}
