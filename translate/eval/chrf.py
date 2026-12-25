import collections
def chrf(h,r,n=6,beta=2):
    h=h.replace(" ","");r=r.replace(" ","");P=R=0;k=0
    for i in range(1,n+1):
        hc=collections.Counter(h[j:j+i] for j in range(len(h)-i+1));rc=collections.Counter(r[j:j+i] for j in range(len(r)-i+1))
        if not hc or not rc: continue
        m=sum((hc&rc).values());P+=m/sum(hc.values());R+=m/sum(rc.values());k+=1
    if k==0: return 0
    P/=k;R/=k
    return 0 if P+R==0 else (1+beta**2)*P*R/(beta**2*P+R)*100
