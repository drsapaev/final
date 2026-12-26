import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';

import { useDebouncedValue } from '../../hooks/useDebouncedCallback';

export const useCashierSearch = () => {
  const [params, setParams] = useSearchParams();
  const ids = params.getAll('patientId');
  const linked = ids.length > 0;
  const valid = ids.length === 1 && /^[1-9]\d*$/.test(ids[0]) && Number.isSafeInteger(Number(ids[0]));
  const [text, setText] = useState('');
  const [searchFocused, setSearchFocused] = useState(false);
  const delayedText = useDebouncedValue(text, 500);

  // Both cashier lists accept patient:ID. A link is an immediate selection,
  // never a name lookup. An invalid link must not show an unfiltered list.
  const query = linked ? `patient:${valid ? ids[0] : ''}` : text;
  const debouncedQuery = linked || query.startsWith('patient:') || delayedText.startsWith('patient:')
    ? query : delayedText;

  useEffect(() => {
    if (linked) setText('');
  }, [linked]);

  const setQuery = (value: string) => {
    setText(value);
    if (linked) {
      const next = new URLSearchParams(params);
      next.delete('patientId');
      setParams(next, { replace: true });
    }
  };

  return { query, setQuery, searchFocused, setSearchFocused, debouncedQuery };
};
