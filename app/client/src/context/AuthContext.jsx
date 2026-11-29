import { createContext, useContext, useState, useEffect } from 'react';
import api from '../lib/api';

const AuthContext = createContext(null);

export function AuthProvider({ children }) {
    const [user, setUser] = useState(null);
    const [loading, setLoading] = useState(true);

    useEffect(() => {
        // Le versioni precedenti tenevano il token in localStorage: lo togliamo.
        try {
            localStorage.removeItem('token');
        } catch {
            // localStorage non disponibile (navigazione privata): niente da pulire.
        }

        // La sessione è in un cookie httpOnly: si chiede al server chi siamo.
        api.get('/auth/me')
            .then((res) => setUser(res.data.user))
            .catch(() => setUser(null))
            .finally(() => setLoading(false));
    }, []);

    const login = async (email, password) => {
        const res = await api.post('/auth/login', { email, password });
        setUser(res.data.user);
        return res.data;
    };

    const register = async (email, password, name) => {
        const res = await api.post('/auth/register', { email, password, name });
        setUser(res.data.user);
        return res.data;
    };

    // Si risulta usciti solo se il server ha davvero cancellato il cookie: altrimenti,
    // su un computer condiviso, chi arriva dopo si ritroverebbe dentro l'account.
    const logout = async () => {
        await api.post('/auth/logout');
        setUser(null);
    };

    return (
        <AuthContext.Provider value={{ user, loading, login, register, logout }}>
            {children}
        </AuthContext.Provider>
    );
}

export function useAuth() {
    const context = useContext(AuthContext);
    if (!context) {
        throw new Error('useAuth must be used within an AuthProvider');
    }
    return context;
}
