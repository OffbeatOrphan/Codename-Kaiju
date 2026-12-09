// The page for an address that isn't one of the settings app's pages (also the old settings page's /old/).
import { Link } from 'react-router';
import { PageHead } from '@/components/layout';

export function NotFoundPage() {
  return (
    <div className="flex flex-col gap-6">
      <PageHead title="No page here" sub="This address isn't a page of Codename: Kaiju's settings." />
      <p className="m-0">
        <Link to="/status" className="font-medium text-accent-text underline decoration-1 underline-offset-[3px] hover:decoration-2">
          Go to Status
        </Link>
      </p>
    </div>
  );
}
