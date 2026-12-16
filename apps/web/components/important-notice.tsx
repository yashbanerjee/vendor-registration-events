/** Site rules every contractor must read before and after sending a form. */
export function ImportantNotice() {
  return (
    <div className="grid gap-4 text-sm leading-6 text-[var(--text,inherit)]">
      <section>
        <h3 className="eyebrow text-accent">Mandatory PPE requirements</h3>
        <p className="mt-1">
          All contractors are required to wear the appropriate Personal Protective Equipment (PPE) at all times while on site.
        </p>
      </section>

      <section>
        <h3 className="eyebrow text-accent">Non-compliance</h3>
        <p className="mt-1">Failure to comply with PPE requirements may result in:</p>
        <ul className="mt-1 list-disc space-y-1 pl-5">
          <li>Immediate removal from site.</li>
          <li>Suspension of work activities.</li>
          <li>Temporary suspension of site access until compliance is achieved.</li>
          <li>Further action or contractor penalties in cases of repeated or serious violations.</li>
        </ul>
      </section>

      <section>
        <h3 className="eyebrow text-accent">Stand submission deadline</h3>
        <p className="mt-1">
          The deadline for submission of all stand designs and technical documentation is <strong>15 December 2026</strong>.
        </p>
        <p className="mt-2">
          All contractors and exhibitors are required to ensure that their submissions are completed and uploaded through the portal by the specified deadline.
        </p>
        <p className="mt-2">
          If the deadline has already passed, you can still submit — please complete and send your form as soon as possible.
        </p>
      </section>

      <section>
        <h3 className="eyebrow text-accent">Rigging not permitted</h3>
        <p className="mt-1">Rigging is not permitted anywhere within the venue.</p>
        <p className="mt-2">No suspended structures, hanging elements or overhead installations are permitted.</p>
        <p className="mt-2">
          All stand designs and construction plans must comply with this requirement. Any design incorporating rigging will not be approved and must be revised accordingly.
        </p>
      </section>
    </div>
  );
}
