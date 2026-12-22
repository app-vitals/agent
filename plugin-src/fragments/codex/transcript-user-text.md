            payload = entry.get('payload') or {}
            if (entry.get('type') != 'response_item'
                    or payload.get('type') != 'message'
                    or payload.get('role') != 'user'):
                continue
            content = ''.join(
                b.get('text', '') for b in payload.get('content') or []
                if isinstance(b, dict) and b.get('type') == 'input_text')