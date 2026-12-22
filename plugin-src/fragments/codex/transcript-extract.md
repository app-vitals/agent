        # Rollout lines are {type, payload}; the conversation is in response_item.
        if entry.get('type') != 'response_item':
            continue
        payload = entry.get('payload') or {}
        ptype = payload.get('type')

        if ptype == 'message':
            text = ''.join(
                b.get('text', '') for b in payload.get('content') or []
                if isinstance(b, dict) and b.get('type') in ('input_text', 'output_text')
            ).strip()
            if not text:
                continue
            if payload.get('role') == 'user':
                if initial_prompt is None:
                    initial_prompt = text
            elif payload.get('role') == 'assistant':
                if '[silent]' in text:
                    ended_silently = True
                assistant_texts.append(text)
        elif ptype == 'function_call' and payload.get('name') in ('shell', 'exec_command'):
            try:
                args = json.loads(payload.get('arguments') or '{}')
            except json.JSONDecodeError:
                continue
            cmd = args.get('command') or args.get('cmd') or ''
            if isinstance(cmd, list):
                cmd = ' '.join(cmd)
            if cmd:
                bash_commands.append({'command': cmd[:300], 'description': ''})
        elif ptype == 'local_shell_call':
            cmd = (payload.get('action') or {}).get('command') or []
            if cmd:
                bash_commands.append({'command': ' '.join(cmd)[:300], 'description': ''})